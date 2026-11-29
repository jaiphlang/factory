// The Restart button: the launcher (bin/factory) starts the factory again,
// and the new process uses the worker image saved in Settings. Runs the real
// launcher on a scratch repository, so it does not share the harness factory.

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { initRepository } from "../server/workspace/index.mjs";
import { tracedKill } from "./kill.mjs";

const home = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repo = mkdtempSync(join(tmpdir(), "factory-restart-"));
const git = (...argv) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...argv], { cwd: repo, encoding: "utf8" });
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
// `promise`'s value, or null after `ms`; the timer does not keep the test alive.
const within = (promise, ms) => {
  let timer;
  return Promise.race([promise, new Promise((done) => { timer = setTimeout(() => done(null), ms); })]).finally(() => clearTimeout(timer));
};
// Generous: a restart waits for the workers to stop, and a loaded machine is slow.
const WAIT_MS = 120000;

let launcher;
let base;
const log = [];

function freePort() {
  return new Promise((done, fail) => {
    const probe = createServer();
    probe.once("error", fail);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });
}

// The launcher's last lines, to say why a wait failed.
const tail = () => log.join("").split("\n").slice(-30).join("\n");

async function call(path, body) {
  const response = await fetch(`${base}/api${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  return { status: response.status, json: await response.json() };
}

// Polls until `probe` returns a value. A refused connection while the
// factory restarts is expected, not a failure.
async function waitFor(what, probe) {
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    if (launcher.exitCode !== null) assert.fail(`the launcher exited (${launcher.exitCode}) while waiting for ${what}:\n${tail()}`);
    const value = await probe().catch(() => null);
    if (value) return value;
    await sleep(250);
  }
  return assert.fail(`timed out waiting for ${what}:\n${tail()}`);
}

const status = () => call("/status").then((answer) => (answer.status === 200 ? answer.json : null));

async function saveImage(image) {
  const started = await call("/settings", { worker_image: image });
  assert.equal(started.status, 202, JSON.stringify(started.json));
  const record = await waitFor("the setting to be saved", async () => {
    const save = (await call(`/files/saves/${started.json.run_id}`)).json;
    return save.status === "running" ? null : save;
  });
  assert.equal(record.status, "succeeded", record.error);
}

// Asks for a restart and waits for the new process to answer with `image`.
async function restartInto(image) {
  const asked = await call("/restart", {});
  assert.equal(asked.status, 202, JSON.stringify(asked.json));
  assert.deepEqual(asked.json, { restarting: true });
  return waitFor(`the restarted factory to run ${image}`, async () => {
    const now = await status();
    return now?.worker_image === image ? now : null;
  });
}

before(async () => {
  execFileSync("git", ["init", "--quiet", "--initial-branch", "main"], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "# restart\n");
  initRepository(repo, { check: "true" });
  git("add", "-A");
  git("commit", "--quiet", "-m", "init");

  // Only this test's settings: a suite run inside a factory inherits that
  // factory's variables (its workspace, state, token, launcher marker).
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("FACTORY_")));
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  launcher = spawn(process.execPath, [join(home, "bin", "factory"), "start", "--workspace", repo, "--isolation", "host", "--port", String(port)], {
    env: {
      ...env,
      FACTORY_DEMO: "1",
      FACTORY_TICK_MS: "150",
      FACTORY_JAIPH: process.env.FACTORY_JAIPH ?? "jaiph",
      FACTORY_WORKER_IMAGE: "env/worker:1",
      FACTORY_USAGE_CMD: "echo 0",
      FACTORY_CURSOR_CMD: "false",
      ANTHROPIC_API_KEY: "",
      CLAUDE_CODE_OAUTH_TOKEN: "",
      CURSOR_API_KEY: "",
      OPENAI_API_KEY: "",
    },
    // Its own process group, so cleanup can reach every process it started.
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (const stream of [launcher.stdout, launcher.stderr]) {
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
      log.push(chunk);
      if (log.length > 400) log.shift();
    });
  }
});

after(async () => {
  if (launcher && launcher.exitCode === null && launcher.signalCode === null) {
    const exited = new Promise((done) => launcher.once("exit", () => done(true)));
    tracedKill("restart after", launcher.pid, "SIGTERM");
    if (!(await within(exited, 30000))) {
      try {
        tracedKill("restart after", -launcher.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }
  rmSync(repo, { recursive: true, force: true });
});

test("Restart starts the factory again with the saved worker image, and clearing it goes back to FACTORY_WORKER_IMAGE", async () => {
  const first = await waitFor("the factory to start", status);
  assert.equal(first.restartable, true, "bin/factory says it restarts the factory");
  assert.equal(first.worker_image, "env/worker:1", "without a setting, FACTORY_WORKER_IMAGE");
  assert.equal(first.worker_image_saved, "");

  await saveImage("example/worker:2");
  const pending = await status();
  assert.equal(pending.worker_image, "env/worker:1", "the running factory keeps its image");
  assert.equal(pending.worker_image_next, "example/worker:2");

  const restarted = await restartInto("example/worker:2");
  assert.equal(restarted.worker_image_saved, "example/worker:2");
  assert.equal(restarted.worker_image_next, "example/worker:2", "nothing is pending after the restart");
  const events = (await call("/activity")).json.events.map((event) => event.text);
  assert.ok(events.includes("factory restarting"), `the restart is in Activity: ${events.join(" | ")}`);
  assert.ok(events.includes("factory worker image set to example/worker:2; used after a restart"));

  await saveImage(null);
  assert.equal((await status()).worker_image_next, "env/worker:1");
  const cleared = await restartInto("env/worker:1");
  assert.equal(cleared.worker_image_saved, "");
  assert.equal(launcher.exitCode, null, "the same launcher kept running throughout");
});

test("stopping the launcher stops the factory cleanly", async () => {
  await waitFor("the factory to answer", status);
  const exited = new Promise((done) => launcher.once("exit", (code, signal) => done({ code, signal })));
  tracedKill("restart stop test", launcher.pid, "SIGTERM");
  const result = await within(exited, 30000);
  assert.ok(result, `the launcher did not exit after SIGTERM:\n${tail()}`);
  assert.deepEqual(result, { code: 0, signal: null }, tail());
  await assert.rejects(fetch(`${base}/healthz`, { signal: AbortSignal.timeout(5000) }), "nothing answers on the port");
});
