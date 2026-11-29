// Replaced and orphan agent containers are stopped through Docker, here a
// stand-in that records each command: never while a run uses one, and
// never one this factory process did not start or another factory owns.

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { PROCESS, PROCESS_LABEL, STATE_LABEL, labelArgs } from "./containers.mjs";
import { Worker, Workers } from "./index.mjs";

const config = { isolation: "docker", workerImage: "worker:1", workerMemory: "", env: {}, children: [], home: "/factory", stateDir: "/state", cloneDir: "/state/clone", handoffDir: "/state/handoff", scratchDir: "/state/scratch", runsDir: "/runs", contextDir: "/state/context", archiveDir: "/state/archive", flowsRel: "flows", maxConcurrent: 2, usageCommand: "", demo: false };

// A stand-in for docker: `ps` lists `containers`; `stop` fails while `failing` holds the name.
function fakeDocker(containers = [], failing = new Set()) {
  const calls = [];
  const docker = async (args) => {
    calls.push(args);
    if (args[0] === "ps") return { ok: true, stdout: containers.map((row) => row.join("\t")).join("\n") + "\n", stderr: "" };
    if (args[0] === "stop" && failing.has(args[1])) return { ok: false, stdout: "", stderr: "Error response from daemon: cannot stop container\n" };
    return { ok: true, stdout: `${args[1]}\n`, stderr: "" };
  };
  return { docker, calls, stops: () => calls.filter((args) => args[0] === "stop").map((args) => args[1]) };
}

function setup(t, fake, extra = {}) {
  let made = 0;
  t.mock.method(Worker.prototype, "start", async function () { if (this.role === "agent") this.container = `jaiph-factory-${++made}`; });
  t.mock.method(Worker.prototype, "stop", async function () {});
  // The image check would call docker itself.
  t.mock.method(Workers.prototype, "startAgent", async function () { await this.agent.start(); });
  const lines = [];
  const workers = new Workers({ ...config, ...extra }, (line) => lines.push(line));
  workers.runDocker = fake.docker;
  return { workers, lines };
}

describe("replaced and orphan agent containers", { concurrency: false }, () => {

test("agent containers are labelled with this factory's state directory and process", async () => {
  const { args } = await new Worker(config, "agent").dockerCommand();
  const labels = args.filter((arg, index) => args[index - 1] === "--label");
  assert.deepEqual(labels, [`${STATE_LABEL}=/state`, `${PROCESS_LABEL}=${PROCESS}`]);
  assert.deepEqual(labelArgs(config, "7@1"), ["--label", `${STATE_LABEL}=/state`, "--label", `${PROCESS_LABEL}=7@1`]);
});

test("a new container runs for new work while the old one drains, and the old one is not stopped under a live run", async (t) => {
  const fake = fakeDocker();
  const { workers } = setup(t, fake);
  await workers.start();
  const old = workers.agent;
  await workers.refreshAgent(["run-a"]);
  const fresh = workers.agent;
  assert.notEqual(fresh, old);
  assert.ok(fresh.container && fresh.container !== old.container, "a new container was started");
  assert.equal(workers.for("triage"), fresh, "new work goes to the new container");
  assert.equal(workers.byRun({ run_id: "run-a" }), old, "polls for the old run go to the old container");
  await workers.retire([{ run_id: "run-a" }]);
  assert.deepEqual(fake.stops(), [], "no stop while the old container serves a run");
  assert.deepEqual(workers.retired, [old]);
  await workers.retire([]);
  assert.deepEqual(fake.stops(), [old.container], "stopped once the run settled");
});

test("a retired container is stopped after its last run settles, not before, and it is logged", async (t) => {
  const fake = fakeDocker();
  const { workers, lines } = setup(t, fake);
  await workers.start();
  const old = workers.agent;
  const current = () => workers.agent;
  await workers.refreshAgent(["run-a", "run-b"]);
  const fresh = current();

  await workers.retire([{ run_id: "run-a" }, { run_id: "run-b" }]);
  await workers.retire([{ run_id: "run-b" }]);
  assert.deepEqual(fake.stops(), [], "a container with a run in flight is never stopped");
  assert.equal(workers.byRun({ run_id: "run-b" }), old);
  assert.equal(current(), fresh, "the current container is never stopped");

  await workers.retire([{ run_id: "run-c" }]);
  assert.deepEqual(fake.stops(), [old.container]);
  assert.ok(lines.includes(`stopped agent container ${old.container}: its last run settled`), lines.join("\n"));
  assert.deepEqual(workers.retired, []);
  assert.equal(current(), fresh);
  await workers.retire([]);
  assert.equal(fake.stops().length, 1, "stopped once");
});

test("a retired container whose run left the active set, including after a cancel or interruption, is stopped; the current container is not", async (t) => {
  const fake = fakeDocker();
  const { workers, lines } = setup(t, fake);
  await workers.start();
  const old = workers.agent;
  await workers.refreshAgent(["run-a"]);
  const fresh = workers.agent;

  await workers.retire([]);
  assert.deepEqual(fake.stops(), [old.container]);
  assert.ok(lines.includes(`stopped agent container ${old.container}: its last run settled`), lines.join("\n"));
  assert.equal(workers.agent, fresh);
  assert.ok(!fake.stops().includes(fresh.container));
  assert.deepEqual(workers.retired, []);
});

test("after a second workflow refresh, a retired container that only lists a run an older container is serving is stopped on the next tick", async (t) => {
  const fake = fakeDocker();
  const { workers, lines } = setup(t, fake);
  await workers.start();
  const older = workers.agent;
  await workers.refreshAgent(["run-a"]);
  const idle = workers.agent;
  await workers.refreshAgent(["run-a"]);
  assert.equal(workers.byRun({ run_id: "run-a" }), older);
  assert.equal(idle.runs.has("run-a"), false, "a refresh records only the runs this container is serving");
  idle.runs.add("run-a");
  const fresh = workers.agent;

  await workers.retire([{ run_id: "run-a" }]);
  assert.deepEqual(fake.stops(), [idle.container]);
  assert.equal(lines.filter((line) => line.startsWith("stopped agent container")).length, 1, "one log line per stop");
  assert.ok(lines.includes(`stopped agent container ${idle.container}: its last run settled`), lines.join("\n"));
  assert.deepEqual(workers.retired.map((worker) => worker.container), [older.container]);
  assert.equal(workers.byRun({ run_id: "run-a" }), older);
  assert.equal(workers.agent, fresh);
  assert.ok(!fake.stops().includes(fresh.container));
  assert.ok(!fake.stops().includes(older.container));
});

test("over the cap, retired containers with no live run are stopped and ones with a live run stay", async (t) => {
  const fake = fakeDocker();
  const { workers, lines } = setup(t, fake, { maxConcurrent: 1 });
  await workers.start();
  const live = workers.agent;
  await workers.refreshAgent(["run-a"]);
  const idle = workers.agent;
  await workers.refreshAgent(["run-a"]);
  const fresh = workers.agent;
  assert.equal(workers.retired.length + 1, 3, "current plus two retired, over the cap of 2");

  await workers.retire([{ run_id: "run-a" }]);
  assert.deepEqual(fake.stops(), [idle.container]);
  assert.equal(lines.filter((line) => line.startsWith("stopped agent container")).length, 1, "one log line per stop");
  assert.ok(lines.includes(`stopped agent container ${idle.container}: its last run settled`), lines.join("\n"));
  assert.deepEqual(workers.retired.map((worker) => worker.container), [live.container]);
  assert.equal(workers.agent, fresh);
  assert.ok(!fake.stops().includes(fresh.container));
  assert.equal(lines.some((line) => line.includes("over the cap")), false, "at the cap after the idle stop, no overflow line");
});

test("over the cap, extra containers that still have a live run stay and that is logged", async (t) => {
  const fake = fakeDocker();
  const { workers, lines } = setup(t, fake, { maxConcurrent: 1 });
  await workers.start();
  const first = workers.agent;
  await workers.refreshAgent(["run-a"]);
  const second = workers.agent;
  await workers.refreshAgent(["run-a", "run-b"]);
  const fresh = workers.agent;

  await workers.retire([{ run_id: "run-a" }, { run_id: "run-b" }]);
  assert.deepEqual(fake.stops(), []);
  assert.deepEqual(workers.retired.map((worker) => worker.container), [first.container, second.container]);
  assert.equal(workers.agent, fresh);
  assert.equal(lines.filter((line) => line.includes("over the cap")).length, 1);
  assert.ok(lines.includes("3 agent containers running, over the cap of 2"), lines.join("\n"));
  await workers.retire([{ run_id: "run-a" }, { run_id: "run-b" }]);
  assert.equal(lines.filter((line) => line.includes("over the cap")).length, 1, "a count still over the cap is not logged again");
});

test("a container replaced with no runs in flight is stopped at once", async (t) => {
  const fake = fakeDocker();
  const { workers } = setup(t, fake);
  await workers.start();
  const old = workers.agent;
  await workers.refreshAgent([]);
  assert.deepEqual(fake.stops(), [old.container]);
  assert.deepEqual(workers.retired, []);
});

test("a failed stop is logged, does not throw, and is tried again", async (t) => {
  const failing = new Set(["jaiph-factory-1"]);
  const fake = fakeDocker([], failing);
  const { workers, lines } = setup(t, fake);
  await workers.start();
  await workers.refreshAgent(["run-a"]);

  await workers.retire([]);
  assert.deepEqual(workers.retired.map((worker) => worker.container), ["jaiph-factory-1"], "still retired");
  assert.ok(lines.some((line) => line.startsWith("could not stop agent container jaiph-factory-1 (its last run settled): Error response from daemon")), lines.join("\n"));

  failing.clear();
  await workers.retire([]);
  assert.deepEqual(fake.stops(), ["jaiph-factory-1", "jaiph-factory-1"]);
  assert.deepEqual(workers.retired, []);
});

test("at start, only this factory's containers from an earlier process are stopped", async (t) => {
  const fake = fakeDocker([
    ["jaiph-factory-0ld0ld00", "/state", "4242@1000"],
    ["jaiph-factory-m1ne0000", "/state", PROCESS],
    ["jaiph-factory-ch11d000", "/state/children/web", "4242@1000"],
    ["jaiph-factory-n01abe10", "", ""],
  ]);
  const { workers, lines } = setup(t, fake);
  await workers.start();
  assert.deepEqual(fake.stops(), ["jaiph-factory-0ld0ld00"]);
  assert.ok(lines.includes("stopped agent container jaiph-factory-0ld0ld00: left by an earlier factory process (4242@1000)"), lines.join("\n"));
  const ps = fake.calls.find((args) => args[0] === "ps");
  assert.deepEqual(ps.slice(0, 3), ["ps", "--filter", "name=jaiph-factory-"]);
});

test("host isolation never calls docker at start", async (t) => {
  const fake = fakeDocker([["jaiph-factory-0ld0ld00", "/state", "4242@1000"]]);
  t.mock.method(Worker.prototype, "start", async function () {});
  const workers = new Workers({ ...config, isolation: "host" });
  workers.runDocker = fake.docker;
  await workers.start();
  assert.deepEqual(fake.calls, []);
});

});
