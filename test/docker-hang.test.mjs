// Chaos: Docker's daemon hangs on `docker stop`. A container with a live run
// keeps running and untouched, no docker call is issued except the version
// probe, and the state says Docker is suspect, until the daemon answers.

import assert from "node:assert/strict";
import { test } from "node:test";

import { DockerGate } from "../server/workers/docker-gate.mjs";
import { Worker, Workers } from "../server/workers/index.mjs";
import { standIn } from "./fake-docker.mjs";

const config = { isolation: "docker", workerImage: "worker:1", workerMemory: "", env: {}, children: [], home: "/factory", stateDir: "/state", cloneDir: "/state/clone", handoffDir: "/state/handoff", scratchDir: "/state/scratch", runsDir: "/runs", contextDir: "/state/context", archiveDir: "/state/archive", flowsRel: "flows", maxConcurrent: 2, usageCommand: "", demo: false };

const wait = (ms) => new Promise((done) => setTimeout(done, ms));

test("docker stop never returns: the container with a live run keeps running, only the probe is issued, and Docker is suspect", async (t) => {
  const docker = standIn(t);
  docker.hang("stop");
  docker.down();
  const lines = [];
  const log = (line) => lines.push(line);
  const gate = new DockerGate({ program: docker.program, log, timeouts: { stop: 200, version: 200 }, backoff: [60, 60] });
  t.after(() => gate.close());
  let made = 0;
  const ended = [];
  t.mock.method(Worker.prototype, "start", async function () { if (this.role === "agent") this.container = `jaiph-factory-${++made}`; });
  t.mock.method(Worker.prototype, "stop", async function (options) { ended.push([this.container, options]); });
  t.mock.method(Workers.prototype, "startAgent", async function () { await this.agent.start(); });
  const workers = new Workers(config, log, gate);
  const active = [{ run_id: "run-a", role: "agent" }];
  workers.activeRuns = () => active;
  await workers.start();
  const live = workers.agent;
  await workers.refreshAgent(["run-a"]);
  // The fresh container has no run, so the next tick stops it; its stop hangs.
  await workers.refreshAgent(["run-a"]);
  await workers.retire(active);
  assert.equal(gate.state().suspect, true, "the timed-out stop marks Docker suspect");

  // Later ticks, a retire and another refresh: nothing reaches Docker.
  await workers.retire(active);
  await workers.refreshAgent(["run-a"]).catch(() => {});
  await wait(400);
  const verbs = docker.calls().map((call) => call.split(" ")[0]);
  assert.deepEqual(verbs.filter((verb) => verb !== "version"), ["ps", "stop"], docker.calls().join("\n"));
  assert.ok(verbs.filter((verb) => verb === "version").length >= 2, "the probe runs on its backoff");
  assert.ok(docker.calls().every((call) => !call.includes(live.container)), "the container with the live run is never named in a docker call");
  assert.equal(ended.some(([name]) => name === live.container), false, "nor is its client ended");
  assert.equal(workers.byRun({ run_id: "run-a" }), live);
  assert.equal(workers.dockerState.suspect, true);
  assert.ok(lines.some((line) => line.includes("Docker is not responding")), lines.join("\n"));

  // The factory stops: the live container is let go of by its client only.
  await workers.stop();
  assert.deepEqual(ended.find(([name]) => name === live.container), [live.container, { release: true }]);
  assert.ok(docker.calls().every((call) => !call.includes(live.container)));
});

test("when the daemon answers the probe again, Docker is no longer suspect and calls go through", async (t) => {
  const docker = standIn(t);
  docker.hang("rm");
  docker.down();
  const gate = new DockerGate({ program: docker.program, timeouts: { rm: 100, version: 200 }, backoff: [50] });
  t.after(() => gate.close());
  await gate.call(["rm", "-f", "jaiph-factory-x"]);
  assert.equal(gate.state().suspect, true);
  docker.up();
  await wait(400);
  assert.equal(gate.state().suspect, false);
  assert.equal((await gate.call(["inspect", "jaiph-factory-y"])).ok, true);
});
