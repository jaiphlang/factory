// The gate every docker call goes through, against the stand-in `docker`
// script of test/fake-docker.mjs.

import assert from "node:assert/strict";
import { test } from "node:test";

import { standIn } from "../../test/fake-docker.mjs";
import { DockerGate, TIMEOUTS } from "./docker-gate.mjs";

const wait = (ms) => new Promise((done) => setTimeout(done, ms));

test("the shipped timeouts: 5 s for version and info, 40 s for stop", () => {
  assert.equal(TIMEOUTS.version, 5000);
  assert.equal(TIMEOUTS.info, 5000);
  assert.equal(TIMEOUTS.stop, 40000);
  for (const verb of ["run", "create", "stop", "rm", "inspect", "version", "info"]) assert.ok(TIMEOUTS[verb] || verb === "run", `${verb} has a timeout`);
});

test("a call logs its command and duration, and returns the output", async (t) => {
  const docker = standIn(t);
  const lines = [];
  const gate = new DockerGate({ program: docker.program, log: (line) => lines.push(line) });
  const result = await gate.call(["inspect", "jaiph-factory-a"]);
  assert.equal(result.ok, true);
  assert.equal(result.stdout.trim(), "out inspect");
  assert.ok(lines.some((line) => /^docker inspect jaiph-factory-a: ok \(\d+ ms\)$/.test(line)), lines.join("\n"));
  assert.equal(gate.state().suspect, false);
});

test("a call past its timeout is killed, logged with a kill-trace line, and does not hang the caller", async (t) => {
  const docker = standIn(t);
  docker.hang("inspect");
  const lines = [];
  const gate = new DockerGate({ program: docker.program, log: (line) => lines.push(line), timeouts: { inspect: 150 } });
  const started = Date.now();
  const result = await gate.call(["inspect", "jaiph-factory-a"]);
  assert.ok(Date.now() - started < 3000);
  assert.equal(result.ok, false);
  assert.equal(result.timedOut, true);
  assert.ok(lines.some((line) => line.startsWith("kill-trace: docker gate (docker inspect jaiph-factory-a")), lines.join("\n"));
  assert.ok(lines.some((line) => /^docker inspect jaiph-factory-a: timed out after .* and was killed \(\d+ ms\)$/.test(line)), lines.join("\n"));
  assert.equal(gate.state().suspect, false, "only a stop or rm that times out marks Docker suspect");
});

test("a stop that times out marks Docker suspect; calls are blocked except the probe; a probe that answers clears it", async (t) => {
  const docker = standIn(t);
  docker.hang("stop");
  docker.down();
  const lines = [];
  const gate = new DockerGate({ program: docker.program, log: (line) => lines.push(line), timeouts: { stop: 150, version: 300 }, backoff: [60000] });
  t.after(() => gate.close());
  const stopped = await gate.call(["stop", "jaiph-factory-a"]);
  assert.equal(stopped.timedOut, true);
  assert.equal(gate.state().suspect, true);
  assert.match(gate.state().command, /docker stop jaiph-factory-a/);

  const blocked = await gate.call(["inspect", "jaiph-factory-b"]);
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.ok, false);
  assert.throws(() => gate.spawn(["run", "--name", "jaiph-factory-c"], {}), /Docker is not responding/);
  assert.deepEqual(docker.calls(), ["stop jaiph-factory-a"], "nothing was issued while suspect");

  assert.equal(await gate.probe(), false, "Docker still does not answer");
  assert.equal(gate.state().suspect, true);
  assert.equal(docker.calls().filter((call) => call.startsWith("version")).length, 1);

  docker.up();
  assert.equal(await gate.probe(), true);
  assert.equal(gate.state().suspect, false);
  assert.equal((await gate.call(["inspect", "jaiph-factory-b"])).ok, true, "calls are issued again");
  assert.ok(lines.some((line) => line.includes("Docker is not responding cleared")), lines.join("\n"));
});

test("a timed-out rm marks Docker suspect too, and the probe runs on its backoff by itself", async (t) => {
  const docker = standIn(t);
  docker.hang("rm");
  docker.down();
  const gate = new DockerGate({ program: docker.program, timeouts: { rm: 100, version: 200 }, backoff: [50, 50] });
  t.after(() => gate.close());
  await gate.call(["rm", "-f", "jaiph-factory-a"]);
  assert.equal(gate.state().suspect, true);
  await wait(400);
  assert.ok(docker.calls().filter((call) => call.startsWith("version")).length >= 2, "probes on the backoff");
  assert.ok(docker.calls().every((call) => call.startsWith("rm") || call.startsWith("version")), docker.calls().join("\n"));
  docker.up();
  await wait(500);
  assert.equal(gate.state().suspect, false, "the first probe that answers clears it");
});
