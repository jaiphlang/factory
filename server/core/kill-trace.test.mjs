import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";

import { killLine, selfTrace, stopLine, traceKill } from "./kill-trace.mjs";

test("a kill-trace line names the caller, the target, its group and the signal", () => {
  const lines = [];
  traceKill((line) => lines.push(line), "worker.stop", process.pid, "SIGTERM");
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^kill-trace: worker\.stop \(pid=\d+ ppid=\d+ pgid=\d+\) sends SIGTERM to pid \d+ \(pgid=\d+\)$/);
  assert.match(killLine("x", -4242, "SIGKILL"), /sends SIGKILL to group 4242 \(pgid=4242\)/);
  assert.match(selfTrace(), new RegExp(`^pid=${process.pid} ppid=${process.ppid} pgid=\\d+$`));
  assert.match(stopLine("retire", "jaiph-factory-a"), /runs docker stop jaiph-factory-a/);
});

test("a failing log does not stop the signal", async () => {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"]);
  const exited = new Promise((done) => child.once("exit", (code, signal) => done(signal)));
  const lines = [];
  traceKill((line) => lines.push(line), "test", child.pid, "SIGTERM");
  child.kill("SIGTERM");
  assert.equal(await exited, "SIGTERM");
  assert.match(lines[0], new RegExp(`sends SIGTERM to pid ${child.pid}`));
  assert.doesNotThrow(() => traceKill(() => { throw new Error("log is closed"); }, "test", child.pid, "SIGTERM"));
});
