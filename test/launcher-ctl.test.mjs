// restart and stop talk to the launcher through its pid file. A relative
// start (node bin/factory, ./bin/factory, npm start) is that launcher: the
// command must not delete its lock. A changed bin/factory hands the lock to
// the new launcher, and the factory comes back.

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { initRepository } from "../server/workspace/index.mjs";
import { tracedKill } from "./kill.mjs";
import { classifyLauncher, processCommand, recordPath } from "../server/workspace/launcher.mjs";

const home = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const factoryBin = join(home, "bin", "factory");
const WAIT_MS = 120000;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const within = (promise, ms) => {
  let timer;
  return Promise.race([promise, new Promise((done) => { timer = setTimeout(() => done(null), ms); })]).finally(() => clearTimeout(timer));
};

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

function cleanEnv(extra) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("FACTORY_")));
  return {
    ...env,
    FACTORY_DEMO: "1",
    FACTORY_TICK_MS: "150",
    FACTORY_JAIPH: process.env.FACTORY_JAIPH ?? "jaiph",
    FACTORY_PROJECT: "proof-project",
    FACTORY_WORKER_IMAGE: "env/worker:1",
    FACTORY_USAGE_CMD: "echo 0",
    FACTORY_CURSOR_CMD: "false",
    ANTHROPIC_API_KEY: "",
    CLAUDE_CODE_OAUTH_TOKEN: "",
    CURSOR_API_KEY: "",
    OPENAI_API_KEY: "",
    ...extra,
  };
}

function scratchRepo() {
  const repo = mkdtempSync(join(tmpdir(), "factory-ctl-"));
  execFileSync("git", ["init", "--quiet", "--initial-branch", "main"], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "# ctl\n");
  initRepository(repo, { check: "true" });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "add", "-A"], { cwd: repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "-m", "init"], { cwd: repo });
  return repo;
}

function cli(repo, command, env) {
  return execFileSync(process.execPath, ["bin/factory", command, "--workspace", repo], {
    cwd: home,
    env,
    encoding: "utf8",
  });
}

// One factory, started the way `argv` says, torn down on the way out.
async function boot(argv, { cwd = home } = {}) {
  const repo = scratchRepo();
  const env = cleanEnv();
  const port = await freePort();
  const log = [];
  const child = spawn(argv[0], argv.slice(1).concat(["--workspace", repo, "--isolation", "host", "--port", String(port)]), {
    cwd,
    env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
      log.push(chunk);
      if (log.length > 400) log.shift();
    });
  }
  const base = `http://127.0.0.1:${port}`;
  const tail = () => log.join("").split("\n").slice(-40).join("\n");
  async function call(path, body) {
    const response = await fetch(`${base}/api${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    return { status: response.status, json: await response.json() };
  }
  async function waitFor(what, probe) {
    const deadline = Date.now() + WAIT_MS;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) assert.fail(`the launcher exited (${child.exitCode}) while waiting for ${what}:\n${tail()}`);
      const value = await probe().catch(() => null);
      if (value) return value;
      await sleep(250);
    }
    return assert.fail(`timed out waiting for ${what}:\n${tail()}`);
  }
  const status = () => call("/status").then((answer) => (answer.status === 200 ? answer.json : null));
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((done) => child.once("exit", () => done(true)));
      try {
        cli(repo, "stop", env);
      } catch {
        tracedKill("launcher-ctl stop fallback", child.pid, "SIGTERM");
      }
      if (!(await within(exited, 30000))) {
        try {
          tracedKill("launcher-ctl cleanup", -child.pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    }
    rmSync(repo, { recursive: true, force: true });
  };
  try {
    await waitFor("the factory to start", status);
  } catch (error) {
    await stop();
    throw error;
  }
  return { repo, env, child, base, call, status, waitFor, stop, tail, lock: join(repo, ".jaiph", "factory", "state", "launcher.json") };
}

test("node bin/factory restarts through the launcher, keeps its environment, and hands over a changed launcher", { timeout: 240000 }, async () => {
  const started = await boot([process.execPath, "bin/factory", "start"]);
  const original = readFileSync(factoryBin);
  try {
    const running = await started.status();
    assert.equal(running.project, "proof-project");
    assert.equal(running.restartable, true);
    const record = JSON.parse(readFileSync(started.lock, "utf8"));
    const command = processCommand(record.pid);
    assert.equal(classifyLauncher(command, record.script), "self", command);
    assert.ok(Buffer.byteLength(record.socket) <= 103, record.socket);
    assert.equal(record.socket.includes(started.repo), false);
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: started.repo, encoding: "utf8" }).trim();
    const stamp = record.envStamp;
    assert.match(stamp, /^[0-9a-f]{64}$/);

    const asked = cli(started.repo, "restart", started.env);
    assert.equal(asked.trim(), "restart requested");
    assert.equal(existsSync(started.lock), true, "restart must not delete the lock of a relative start");
    const events = await started.waitFor("the ship restart line", async () => {
      const now = await started.status();
      if (!now) return null;
      const list = (await started.call("/activity")).json.events.map((event) => event.text);
      return list.includes(`restarted after ship to ${head}`) ? list : null;
    });
    assert.equal(JSON.parse(readFileSync(started.lock, "utf8")).envStamp, stamp, "the child was started again with the same environment");
    assert.equal((await started.status()).project, "proof-project");
    const marked = events.filter((text) => text.includes("restarted after ship")).length;

    const before = (await started.call("/activity")).json.events.filter((event) => event.text === "factory restarting").length;
    const unmarked = await started.call("/restart", {});
    assert.equal(unmarked.status, 202);
    // The old process logs "factory restarting" before it stops answering:
    // only an answer after it went down comes from the new one.
    let wentDown = false;
    await started.waitFor("an unmarked restart", async () => {
      const now = await started.status().catch(() => null);
      if (!now) wentDown = true;
      if (!now || !wentDown) return null;
      const list = (await started.call("/activity")).json.events;
      const restarting = list.filter((event) => event.text === "factory restarting").length;
      const shipped = list.filter((event) => event.text.includes("restarted after ship")).length;
      return restarting > before && shipped === marked ? list : null;
    });

    const previous = JSON.parse(readFileSync(started.lock, "utf8")).pid;
    writeFileSync(factoryBin, `${original}\n`);
    try {
      const again = await started.call("/restart", {});
      assert.equal(again.status, 202);
      await started.waitFor("the factory after the launcher changed", async () => {
        const now = await started.status();
        if (!now || !existsSync(started.lock)) return null;
        const next = JSON.parse(readFileSync(started.lock, "utf8"));
        return next.pid !== previous && now.project === "proof-project" ? next : null;
      });
      const handed = JSON.parse(readFileSync(started.lock, "utf8"));
      assert.doesNotThrow(() => process.kill(handed.pid, 0));
      assert.equal((await started.status()).project, "proof-project");
    } finally {
      writeFileSync(factoryBin, original);
    }

    const exited = new Promise((done) => started.child.once("exit", (code, signal) => done({ code, signal })));
    assert.equal(cli(started.repo, "stop", started.env).trim(), "stop requested");
    const result = await within(exited, 30000);
    assert.ok(result, started.tail());
    assert.equal(result.code, 0, started.tail());
    assert.equal(existsSync(started.lock), false, "the pid file is removed when the launcher exits");
    await assert.rejects(fetch(`${started.base}/healthz`, { signal: AbortSignal.timeout(5000) }));
    let stopped;
    try {
      cli(started.repo, "stop", started.env);
      stopped = 0;
    } catch (error) {
      stopped = error.status;
      assert.match(`${error.stderr}`, /no factory is running/);
    }
    assert.equal(stopped, 1);
  } finally {
    if (readFileSync(factoryBin).toString() !== original.toString()) writeFileSync(factoryBin, original);
    await started.stop();
  }
});

test("./bin/factory and npm start are the launcher, and restart does not drop their lock", { timeout: 240000 }, async () => {
  for (const argv of [["./bin/factory", "start"], ["npm", "start", "--"]]) {
    const started = await boot(argv);
    try {
      const record = JSON.parse(readFileSync(started.lock, "utf8"));
      const command = processCommand(record.pid);
      assert.equal(classifyLauncher(command, record.script), "self", `${argv.join(" ")} -> ${command}`);
      assert.equal(cli(started.repo, "restart", started.env).trim(), "restart requested");
      assert.equal(existsSync(started.lock), true, command);
      assert.doesNotThrow(() => process.kill(record.pid, 0), command);
      await started.waitFor("the factory to stay up", async () => {
        const now = await started.status();
        return now?.project === "proof-project" ? now : null;
      });
    } finally {
      await started.stop();
    }
  }
});
