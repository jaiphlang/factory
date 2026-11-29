// The sites that signal a process log the caller, the target and the signal
// (server/core/kill-trace.mjs), so a stray SIGTERM can be traced to a sender.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";

import { stopContainer } from "../server/workers/containers.mjs";
import { Worker } from "../server/workers/index.mjs";
import { tracedKill } from "./kill.mjs";

test("stopping a container logs the docker stop before it runs", async () => {
  const lines = [];
  await stopContainer(async () => ({ ok: true, stdout: "", stderr: "" }), "jaiph-factory-a", "replaced", (line) => lines.push(line));
  assert.match(lines[0], /kill-trace: stopContainer \(replaced\) \(pid=\d+ .*\) runs docker stop jaiph-factory-a/);
});

test("stopping a worker logs each signal it sends to the serve", async () => {
  const lines = [];
  const worker = new Worker({}, "all", (line) => lines.push(line));
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
  worker.child = child;
  await worker.stop();
  const sent = lines.find((line) => line.includes("kill-trace: worker.stop "));
  assert.match(sent, new RegExp(`sends SIGTERM to pid ${child.pid} `));
});

test("a test helper logs the target and the signal it sends", async () => {
  const lines = [];
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
  const exited = new Promise((done) => child.once("exit", (code, signal) => done(signal)));
  assert.equal(tracedKill("kill-trace test", child.pid, "SIGTERM", (line) => lines.push(line)), true);
  assert.equal(await exited, "SIGTERM");
  assert.match(lines[0], new RegExp(`kill-trace: kill-trace test .* sends SIGTERM to pid ${child.pid} `));
});
