// Replaced and orphan agent containers are stopped through Docker, here a
// stand-in that records each command: never while a run uses one, and
// never one this factory process did not start or another factory owns.

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { SEED_LABEL, PROCESS, PROCESS_LABEL, STATE_LABEL, abandonStart, labelArgs, noteFailure } from "./containers.mjs";
import { DockerGate } from "./docker-gate.mjs";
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

async function setup(t, fake, extra = {}) {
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

test("agent containers are labelled with this factory's state directory, process and seeded commit", async () => {
  const { args } = await new Worker(config, "agent").dockerCommand();
  const labels = args.filter((arg, index) => args[index - 1] === "--label");
  // The commit is the clone's HEAD, "" here: this config's clone is not a repository.
  assert.deepEqual(labels, [`${STATE_LABEL}=/state`, `${PROCESS_LABEL}=${PROCESS}`, `${SEED_LABEL}=`]);
  assert.deepEqual(labelArgs(config, "7@1"), ["--label", `${STATE_LABEL}=/state`, "--label", `${PROCESS_LABEL}=7@1`]);
});

test("a new container runs for new work while the old one drains, and the old one is not stopped under a live run", async (t) => {
  const fake = fakeDocker();
  const { workers } = await setup(t, fake);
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
  const { workers, lines } = await setup(t, fake);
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
  const { workers, lines } = await setup(t, fake);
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
  const { workers, lines } = await setup(t, fake);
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
  const { workers, lines } = await setup(t, fake, { maxConcurrent: 1 });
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
  const { workers, lines } = await setup(t, fake, { maxConcurrent: 1 });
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
  const { workers } = await setup(t, fake);
  await workers.start();
  const old = workers.agent;
  await workers.refreshAgent([]);
  assert.deepEqual(fake.stops(), [old.container]);
  assert.deepEqual(workers.retired, []);
});

test("a failed stop is logged, does not throw, and is tried again", async (t) => {
  const failing = new Set(["jaiph-factory-1"]);
  const fake = fakeDocker([], failing);
  const { workers, lines } = await setup(t, fake);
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
  const { workers, lines } = await setup(t, fake);
  await workers.start();
  assert.deepEqual(fake.stops(), ["jaiph-factory-0ld0ld00"]);
  assert.ok(lines.includes("stopped agent container jaiph-factory-0ld0ld00: left by an earlier factory process (4242@1000)"), lines.join("\n"));
  const ps = fake.calls.find((args) => args[0] === "ps");
  assert.deepEqual(ps.slice(0, 4), ["ps", "-a", "--filter", "name=jaiph-factory-"]);
});

test("a container with a live run is left alone on retire and on a factory stop; the client alone is ended", async (t) => {
  const fake = fakeDocker();
  const { workers } = await setup(t, fake);
  const stops = [];
  t.mock.method(Worker.prototype, "stop", async function (options) { stops.push([this.container, options]); });
  const active = [{ run_id: "run-a", role: "agent" }];
  workers.activeRuns = () => active;
  await workers.start();
  const old = workers.agent;
  await workers.refreshAgent(["run-a"]);
  await workers.retire(active);
  assert.deepEqual(fake.calls.filter((args) => args[0] !== "ps"), [], "no docker stop, rm or signal for a container with a live run");
  assert.deepEqual(stops, []);

  await workers.stop();
  assert.deepEqual(fake.stops(), [workers.agent.container], "only the idle current container is stopped through Docker");
  assert.deepEqual(stops.find(([name]) => name === old.container), [old.container, { release: true }], "the live one is let go of by its client only");
  assert.deepEqual(stops.find(([name]) => name === workers.agent.container), [workers.agent.container, { escalate: false }]);
  assert.ok(fake.calls.every((args) => args[0] !== "rm" && !args.includes("-f")), "never rm or -f");
});

test("an empty retired container is stopped with docker stop and its client ends without escalation", async (t) => {
  const fake = fakeDocker();
  const { workers } = await setup(t, fake);
  const stops = [];
  t.mock.method(Worker.prototype, "stop", async function (options) { stops.push(options); });
  await workers.start();
  const old = workers.agent;
  await workers.refreshAgent(["run-a"]);
  await workers.retire([]);
  assert.deepEqual(fake.calls.filter((args) => args[0] !== "ps"), [["stop", old.container]]);
  assert.deepEqual(stops, [{ escalate: false }]);
});

test("a stop Docker refuses leaves the client of a retired container alone", async (t) => {
  const fake = fakeDocker([], new Set(["jaiph-factory-1"]));
  const { workers } = await setup(t, fake);
  const stops = [];
  t.mock.method(Worker.prototype, "stop", async function (options) { stops.push(options); });
  await workers.start();
  await workers.refreshAgent(["run-a"]);
  await workers.retire([]);
  assert.deepEqual(stops, [], "the client is not ended before the container stopped");
});

test("at start, an earlier container that holds a live run is adopted with its port and token and left running", async (t) => {
  const inspected = ["{\"5247/tcp\":[{\"HostIp\":\"127.0.0.1\",\"HostPort\":\"41234\"}]}", "[\"PATH=/bin\",\"JAIPH_SERVE_TOKEN=tok-old\"]"].join("\t");
  const fake = fakeDocker([["jaiph-factory-0ld0ld00", "/state", "4242@1000"]]);
  const docker = fake.docker;
  fake.docker = async (args) => (args[0] === "inspect" ? { ok: true, stdout: `${inspected}\n`, stderr: "" } : await docker(args));
  const { workers, lines } = await setup(t, fake);
  const asked = [];
  t.mock.method(Worker.prototype, "getRun", async function (id) {
    asked.push([this.container, id]);
    return id === "run-a" ? { run_id: id, status: "running" } : null;
  });
  workers.runDocker = fake.docker;
  workers.activeRuns = () => [{ run_id: "run-a", role: "agent" }, { run_id: "run-b", role: "agent" }, { run_id: "ship-1", role: "host" }];
  await workers.start();
  const [adopted] = workers.retired;
  assert.equal(adopted.container, "jaiph-factory-0ld0ld00");
  assert.equal(adopted.url, "http://127.0.0.1:41234");
  assert.equal(adopted.token, "tok-old");
  assert.equal(adopted.running, true);
  assert.deepEqual([...adopted.runs], ["run-a"], "it is asked about each agent run and keeps the ones it knows");
  assert.deepEqual(asked, [["jaiph-factory-0ld0ld00", "run-a"], ["jaiph-factory-0ld0ld00", "run-b"]]);
  assert.equal(workers.byRun({ run_id: "run-a" }), adopted);
  assert.notEqual(workers.agent, adopted, "new work goes to a fresh container");
  assert.deepEqual(fake.stops(), []);
  assert.ok(lines.some((line) => line.startsWith("adopted agent container jaiph-factory-0ld0ld00")), lines.join("\n"));
  assert.equal(lines.some((line) => line.includes("tok-old")), false, "the token is never logged");

  await workers.retire([{ run_id: "run-a" }]);
  assert.deepEqual(fake.stops(), []);
  await workers.retire([]);
  assert.deepEqual(fake.stops(), ["jaiph-factory-0ld0ld00"], "stopped, without -f, once its run settled");
  assert.deepEqual(workers.retired, []);
});

test("an earlier container Docker cannot describe is left as it is while runs are in flight", async (t) => {
  const fake = fakeDocker([["jaiph-factory-0ld0ld00", "/state", "4242@1000"]]);
  const docker = fake.docker;
  fake.docker = async (args) => (args[0] === "inspect" ? { ok: false, stdout: "", stderr: "Docker is not responding" } : await docker(args));
  const { workers, lines } = await setup(t, fake);
  workers.runDocker = fake.docker;
  workers.activeRuns = () => [{ run_id: "run-a", role: "agent" }];
  await workers.start();
  assert.deepEqual(fake.stops(), []);
  assert.deepEqual(workers.retired, []);
  assert.ok(lines.some((line) => line.includes("left as it is")), lines.join("\n"));
});

test("at start, Created and Exited containers of this factory are removed; running, unlabelled and other factories' ones are not", async (t) => {
  const fake = fakeDocker([
    ["jaiph-factory-aa", "/state", "1@1", "created"],
    ["jaiph-factory-bb", "/state", "2@2", "exited"],
    ["jaiph-factory-cc", "/state", "3@3", "running"],
    ["jaiph-factory-dd", "/other", "4@4", "created"],
    ["jaiph-factory-ee", "", "", "created"],
  ]);
  const { workers } = await setup(t, fake);
  workers.activeRuns = () => [{ run_id: "run-a", role: "agent" }];
  await workers.start();
  assert.deepEqual(fake.calls.filter((args) => args[0] === "rm"), [["rm", "-f", "jaiph-factory-aa"], ["rm", "-f", "jaiph-factory-bb"]]);
  assert.deepEqual(fake.stops(), [], "the running container of an earlier process is not stopped while a run may hold it");
});

test("a start that gives up removes its container", async (t) => {
  const calls = [];
  const gate = { spawn: () => { throw new Error("unused"); }, suspect: null, call: async (args) => { calls.push(args); return { ok: true, stdout: "", stderr: "" }; }, abandon: DockerGate.prototype.abandon, hung: async () => false, timeoutFor: () => 1 };
  gate.call = gate.call.bind(gate);
  const worker = new Worker(config, "agent", () => {}, gate);
  worker.container = "jaiph-factory-gone";
  const error = await abandonStart(worker, new Error("x"), true);
  assert.deepEqual(calls, [["rm", "-f", "jaiph-factory-gone"]]);
  assert.equal(error.dockerHung, false);
});

test("a remote worker's failed start neither touches local Docker nor counts twice", async () => {
  const calls = [];
  const gate = { suspect: null, abandon: async (...args) => { calls.push(args); return true; } };
  const worker = new Worker(config, "agent", () => {}, gate);
  worker.connector = { facts: { overNetwork: true } };
  worker.container = "jaiph-factory-remote";
  worker.failures = 0;
  const error = await abandonStart(worker, new Error("x"), true);
  noteFailure(worker);
  assert.deepEqual(calls, []);
  assert.equal(error.dockerHung, undefined);
  assert.equal(worker.failures, 0);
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
