// Chaos: Docker cannot start a container. Each scenario runs a real agent
// Worker against a stand-in docker: no orphan container is left, the wait
// between starts grows 1, 2, 5, 10, 15 min, and the notice names the cause.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";

import { START_BACKOFF } from "../server/workers/containers.mjs";
import { DockerGate, NOT_RESPONDING_NOTICE } from "../server/workers/docker-gate.mjs";
import { Worker, Workers } from "../server/workers/index.mjs";
import { standIn } from "./fake-docker.mjs";

const config = { isolation: "docker", workerImage: "worker:1", workerMemory: "", env: {}, children: [], home: "/factory", stateDir: "/state", cloneDir: "/state/clone", handoffDir: "/state/handoff", scratchDir: "/state/scratch", runsDir: "/runs", contextDir: "/state/context", archiveDir: "/state/archive", flowsRel: "flows", maxConcurrent: 2, usageCommand: "", demo: false, startGiveUpMs: 300 };

const wait = (ms) => new Promise((done) => setTimeout(done, ms));

function setup(t, docker, timeouts = {}) {
  const stateDir = mkdtempSync(`${tmpdir()}/docker-start-`);
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const lines = [];
  const gate = new DockerGate({ program: docker.program, log: (line) => lines.push(line), timeouts: { version: 200, create: 200, rm: 500, image: 200, ...timeouts }, backoff: [50] });
  t.after(() => gate.close());
  t.mock.method(Worker.prototype, "health", async () => ({}));
  const workers = new Workers({ ...config, stateDir }, (line) => lines.push(line), gate);
  return { gate, workers, lines, agent: () => workers.agent };
}

// The names `docker run` was given, and those removed.
const created = (docker) => docker.calls().filter((call) => call.startsWith("run ")).map((call) => /--name (\S+)/.exec(call)[1]);
const removed = (docker) => docker.calls().filter((call) => call.startsWith("rm -f ")).map((call) => call.slice(6));
const down = (workers) => workers.problems().find((problem) => problem.kind === "down");

test("docker run hangs: the give-up removes its container, Docker is not responding, and the wait grows", async (t) => {
  const docker = standIn(t);
  docker.hang("run");
  docker.hang("create");
  const { workers, gate } = setup(t, docker);
  await assert.rejects(workers.agent.start());
  assert.deepEqual(removed(docker).filter((name) => created(docker).includes(name)), created(docker), "no orphan: every created container is removed");
  assert.equal(gate.state().suspect, true);
  assert.equal(workers.agent.error, NOT_RESPONDING_NOTICE);
  assert.equal(down(workers).error, NOT_RESPONDING_NOTICE);
  assert.equal(workers.agent.backoffMs, START_BACKOFF[0]);
  assert.deepEqual(START_BACKOFF, [60000, 120000, 300000, 600000, 900000]);
  // While suspect nothing is started, and the failures climb to the cap.
  const steps = [];
  for (let index = 0; index < 6; index += 1) {
    await workers.agent.start().catch(() => {});
    steps.push(workers.agent.backoffMs);
  }
  assert.deepEqual(steps, [120000, 300000, 600000, 900000, 900000, 900000]);
  assert.equal(created(docker).length, 1, "no further container while Docker does not answer");
});

test("docker run hangs but the daemon answers: the give-up removes its container and the usual notice stays", async (t) => {
  const docker = standIn(t);
  docker.hang("run");
  const { workers } = setup(t, docker);
  await assert.rejects(workers.agent.start());
  assert.deepEqual(removed(docker).filter((name) => created(docker).includes(name)), created(docker));
  assert.ok(docker.calls().some((call) => call.startsWith("create ")), "a trivial create checks the daemon");
  assert.match(workers.agent.error, /^The agent worker \(container\) could not start/);
  assert.equal(workers.agent.backoffMs, 60000);
});

test("docker run exits at once: its container is removed, the usual notice, no daemon check", async (t) => {
  const docker = standIn(t);
  const { workers, gate } = setup(t, docker);
  await assert.rejects(workers.agent.start());
  assert.deepEqual(removed(docker), created(docker));
  assert.equal(gate.state().suspect, false);
  assert.match(workers.agent.error, /^The agent worker \(container\) could not start/);
  assert.ok(!docker.calls().some((call) => call.startsWith("create ")));
  await workers.agent.start().catch(() => {});
  await workers.agent.start().catch(() => {});
  assert.equal(workers.agent.backoffMs, 300000);
});

test("docker inspect hangs: no container is created and the notice says Docker is not responding", async (t) => {
  const docker = standIn(t);
  docker.hang("image");
  const { workers, gate } = setup(t, docker);
  await assert.rejects(workers.startAgent());
  assert.equal(gate.state().suspect, true);
  assert.equal(workers.agent.error, NOT_RESPONDING_NOTICE);
  assert.deepEqual(created(docker), []);
  assert.equal(down(workers).error, NOT_RESPONDING_NOTICE);
});

test("the daemon comes back: the notice clears and the wait starts over", async (t) => {
  const docker = standIn(t);
  docker.hang("run");
  docker.hang("create");
  docker.down();
  const { workers, gate } = setup(t, docker);
  await assert.rejects(workers.agent.start());
  assert.equal(workers.agent.error, NOT_RESPONDING_NOTICE);
  await workers.agent.start().catch(() => {});
  assert.equal(workers.agent.failures, 2);
  docker.release("run");
  docker.release("create");
  docker.listen();
  docker.up();
  await wait(400);
  assert.equal(gate.state().suspect, false);
  assert.equal(workers.agent.failures, 0, "the wait starts over");
  assert.equal(workers.agent.triedAt, 0, "the next try is due at once");
  assert.equal(await workers.revive(), true);
  assert.equal(workers.agent.error, "");
  assert.equal(down(workers), undefined, "the notice is gone");
  assert.equal(workers.agent.backoffMs, 0);
  await workers.agent.stop({ release: true });
});
