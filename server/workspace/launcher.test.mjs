// The launcher lock: who counts as this factory's launcher, the short socket,
// and a pid that is not that launcher.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  SOCKET_PATH_MAX, childEnv, classifyLauncher, envStamp, forgetLauncher, noteChildEnv, openLauncher, processCommand, recordPath, requestLauncher, socketPathFor, takeRestartMarker, writeRestartMarker,
} from "./launcher.mjs";

const home = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const script = join(home, "bin", "factory");
const scratch = mkdtempSync(join(tmpdir(), "launcher-unit-"));
const alive = [];

after(() => {
  for (const child of alive) {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
  }
  rmSync(scratch, { recursive: true, force: true });
});

function stateDir(name) {
  const dir = join(scratch, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function keep(child) {
  alive.push(child);
  return new Promise((done, fail) => {
    child.once("error", fail);
    child.once("spawn", () => done(child));
  });
}

test("a relative start is this launcher, and another checkout's absolute path is not", () => {
  assert.equal(classifyLauncher("/opt/cursor-agent/node bin/factory start --workspace /repo", script), "self");
  assert.equal(classifyLauncher("node bin/factory start", script), "self");
  assert.equal(classifyLauncher("node ./bin/factory start", script), "self");
  assert.equal(classifyLauncher("./bin/factory start", script), "self");
  assert.equal(classifyLauncher("npm start", script), "self");
  assert.equal(classifyLauncher("npm start -- --workspace /repo", script), "self");
  assert.equal(classifyLauncher("npm run start", script), "self");
  assert.equal(classifyLauncher("/usr/local/bin/npm start --workspace /repo", script), "self");
  assert.equal(classifyLauncher(`/usr/bin/node ${script} start`, script), "self");
  assert.equal(classifyLauncher("/usr/bin/node /other/repo/bin/factory start", script), "other");
  assert.equal(classifyLauncher("sleep 60", script), "other");
  assert.equal(classifyLauncher("", script), "other");
});

test("the launcher sources do not read /proc", () => {
  for (const file of [join(home, "server", "workspace", "launcher.mjs"), join(home, "bin", "factory")]) {
    assert.equal(readFileSync(file, "utf8").includes("/proc"), false, file);
  }
});

test("the socket path stays short even when the state directory is deeper than 104 bytes", async () => {
  const dir = stateDir(join("d".repeat(90), "factory-state"));
  assert.ok(Buffer.byteLength(join(dir, "launcher.sock")) > 104);
  const socket = socketPathFor(dir);
  assert.ok(Buffer.byteLength(socket) <= SOCKET_PATH_MAX, socket);
  assert.equal(socket.includes(dir), false);
  let asked = null;
  const opened = await openLauncher({
    stateDir: dir,
    script,
    onRequest(op, commit) { asked = { op, commit }; },
  });
  assert.equal(opened.already, false);
  assert.equal(statSync(join(socket, "..")).mode & 0o777, 0o700);
  const result = await requestLauncher(dir, "restart", { commit: "abc1234def" });
  assert.deepEqual(result, { ok: true, message: "restart requested" });
  assert.deepEqual(asked, { op: "restart", commit: "abc1234def" });
  assert.equal(existsSync(recordPath(dir)), true, "a live launcher keeps its pid file");
  opened.release();
  assert.equal(existsSync(recordPath(dir)), false);
  assert.equal(existsSync(socket), false);
});

test("a dead pid and a live process that is not this launcher are removed and never signalled", async () => {
  const dead = await keep(spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"]));
  dead.kill("SIGKILL");
  await new Promise((done) => dead.once("exit", () => done()));
  const deadDir = stateDir("dead");
  writeFileSync(recordPath(deadDir), `${JSON.stringify({ pid: dead.pid, token: "nope", socket: join(deadDir, "missing.sock"), script })}\n`);
  const deadResult = await requestLauncher(deadDir, "stop");
  assert.deepEqual(deadResult, { ok: false, message: "no factory is running" });
  assert.equal(existsSync(recordPath(deadDir)), false);

  const lookalike = await keep(spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "bin/factory"]));
  const command = processCommand(lookalike.pid);
  assert.equal(classifyLauncher(command, script), "self", command);
  const liveDir = stateDir("lookalike");
  writeFileSync(recordPath(liveDir), `${JSON.stringify({ pid: lookalike.pid, token: "nope", socket: join(liveDir, "missing.sock"), script })}\n`);
  const liveResult = await requestLauncher(liveDir, "restart");
  assert.deepEqual(liveResult, { ok: false, message: "no factory is running" });
  assert.equal(existsSync(recordPath(liveDir)), false);
  assert.doesNotThrow(() => process.kill(lookalike.pid, 0), "the lookalike was signalled");
  lookalike.kill("SIGKILL");
});

test("no pid file is not running, and a second open sees the live launcher", async () => {
  const dir = stateDir("twice");
  assert.deepEqual(await requestLauncher(dir, "restart"), { ok: false, message: "no factory is running" });
  const opened = await openLauncher({ stateDir: dir, script, onRequest() {} });
  const again = await openLauncher({ stateDir: dir, script, onRequest() {} });
  assert.equal(again.already, true);
  opened.release();
});

test("two state directories do not share a socket, and the child environment stamp is stable", async () => {
  const left = stateDir("left");
  const right = stateDir("right");
  assert.notEqual(socketPathFor(left), socketPathFor(right));
  const opened = await openLauncher({ stateDir: left, script, onRequest() {} });
  const env = childEnv({ FACTORY_PROJECT: "proof", PATH: "/usr/bin" }, "1");
  const first = noteChildEnv(left, env);
  const second = noteChildEnv(left, childEnv({ PATH: "/usr/bin", FACTORY_PROJECT: "proof" }, "1"));
  assert.equal(first, second);
  assert.equal(first, envStamp(env));
  assert.notEqual(noteChildEnv(left, childEnv({ FACTORY_PROJECT: "other" }, "1")), first);
  opened.release();
  forgetLauncher(right);
});

test("the ship example is documentation, not the flow the factory runs", () => {
  const example = readFileSync(join(home, "docs", "examples", "ship.jh"), "utf8");
  assert.match(example, /jaiph-factory restart/);
  assert.match(example, /Pulls and restarts the factory\./);
  assert.doesNotMatch(readFileSync(join(home, "flows", "ship.jh"), "utf8"), /jaiph-factory/);
  // It replaces main and reuses the file's own pull: no script of ship.jh again.
  assert.match(example, /export def main\(commit, target, branch\)/);
  assert.match(example, /refusal\(commit, target, branch\)/);
  assert.doesNotMatch(example, /script (pull_commit|ship_result) /);
  assert.doesNotMatch(example, /after_pull|pull_into/);
  assert.match(readFileSync(join(home, "docs", "workflows.md"), "utf8"), /examples\/ship\.jh/);
  assert.match(readFileSync(join(home, "docs", "running.md"), "utf8"), /launcher\.json/);
  assert.match(readFileSync(join(home, "docs", "running.md"), "utf8"), /examples\/ship\.jh/);
  assert.match(readFileSync(join(home, "docs", "pipeline.md"), "utf8"), /restarted after ship to/);
  assert.match(readFileSync(join(home, "docs", "architecture.md"), "utf8"), /releases launcher\.json/);
});

test("a ship restart marker is read once and an empty one shows nothing", () => {
  const dir = stateDir("marker");
  writeRestartMarker(dir, "ABCDEF1234567");
  assert.equal(takeRestartMarker(dir), "abcdef1234567");
  assert.equal(existsSync(join(dir, "ship-restart.json")), false);
  assert.equal(takeRestartMarker(dir), "");
  writeRestartMarker(dir, "not a commit");
  assert.equal(existsSync(join(dir, "ship-restart.json")), false);
});
