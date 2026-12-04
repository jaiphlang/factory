// The doctor and the agent containers: it works on the container that runs
// the hung run, and its restart_worker cancels only that run while new work
// moves to a fresh container. Real Workers and dispatch; each container
// and Docker are stand-ins that record what is done to them.

import assert from "node:assert/strict";
import { test } from "node:test";

import { Worker, Workers } from "../workers/index.mjs";
import * as doctor from "./doctor.mjs";
import { Factory } from "./index.mjs";
import * as settle from "./settle.mjs";
import * as shutdown from "./shutdown.mjs";
import * as watchdog from "./watchdog.mjs";
import * as workflows from "./workflows.mjs";
import { updateInPlace } from "../core/recipe.mjs";

const T0 = Date.parse("2026-11-24T10:00:00Z");
const MINUTE = 60000;
const iso = (ms) => new Date(ms).toISOString();
const stalled = T0 + 11 * MINUTE;
const config = { isolation: "docker", workerImage: "worker:1", workerMemory: "", env: {}, children: [], home: "/factory", stateDir: "/state", cloneDir: "/state/clone", handoffDir: "/state/handoff", scratchDir: "/state/scratch", runsDir: "/runs", contextDir: "/state/context", archiveDir: "/state/archive", flowsRel: "flows", maxConcurrent: 4, usageCommand: "", demo: false };

// Containers as stand-ins: each start is a new container, unless `failStart`
// says the next agent start fails. `results` is what every worker says of a run.
async function containers(t) {
  const fake = { made: 0, failStart: false, results: new Map(), invoked: [], cancelled: [], stopped: [], restarted: [], docker: [] };
  t.mock.method(Worker.prototype, "start", async function () {
    if (this.role === "agent" && fake.failStart) {
      this.error = "The agent worker (container) could not start: no memory.";
      throw new Error(this.error);
    }
    if (this.role === "agent") this.container = `jaiph-factory-${++fake.made}`;
    this.url = "http://worker.test";
    this.child = {};
  });
  t.mock.method(Worker.prototype, "stop", async function () { fake.stopped.push(this.container); this.child = null; });
  t.mock.method(Worker.prototype, "restart", async function () { fake.restarted.push(this.container); });
  t.mock.method(Worker.prototype, "health", async function () { return this.wedged ? null : { ok: true }; });
  t.mock.method(Worker.prototype, "getRun", async (id) => fake.results.get(id) ?? null);
  t.mock.method(Worker.prototype, "invoke", async function (def) {
    const run = { run_id: `${def}-run-${fake.invoked.length + 1}`, status: "running" };
    fake.invoked.push({ def, container: this.container });
    fake.results.set(run.run_id, run);
    return run;
  });
  t.mock.method(Worker.prototype, "cancel", async function (id) {
    fake.cancelled.push({ id, container: this.container });
    fake.results.set(id, { run_id: id, status: "cancelled", result_text: "cancelled" });
  });
  t.mock.method(Workers.prototype, "startAgent", async function () { await this.agent.start(); });
  return fake;
}

// Two issues building on the agent container: I-0001's build hangs since
// T0, I-0002's started a minute before the watchdog looks and goes on.
async function fakeFactory(t) {
  const fake = await containers(t);
  const workers = new Workers(config);
  workers.runDocker = async (args) => {
    fake.docker.push(args);
    return { ok: true, stdout: args[0] === "ps" ? "" : `${args[1]}\n`, stderr: "" };
  };
  await workers.start();
  const issue = (id, title) => ({ id, title, state: "building", interventions: 0, thread: [], history: [], runs: [] });
  const issues = [issue("I-0001", "Hung build"), issue("I-0002", "Healthy build")];
  const build = (n, at) => ({ run_id: `build-run-${n}`, def: "build", role: "agent", issue: `I-000${n}`, stage: "build", started_at: iso(at) });
  const store = {
    state: { active: [build(1, T0), build(2, stalled - MINUTE)] },
    activity: [],
    listIssues: () => issues,
    getIssue: (id) => issues.find((item) => item.id === id) ?? null,
    saveIssue() {},
    update(ref, recipe, options) { const target = updateInPlace((id) => this.getIssue?.(id), ref, recipe, options); this.saveIssue?.(target); return target; },
    draft(ref) { return typeof ref === "string" ? this.getIssue?.(ref) : ref; },
    saveState() {},
    addActive: (entry) => store.state.active.push(entry),
    removeActive(id) { store.state.active = store.state.active.filter((entry) => entry.run_id !== id); },
    logDispatch: (entry) => store.activity.push(entry),
    say: (target, by, kind, text) => target.thread.push({ at: iso(Date.now()), by, kind, text }),
    transition(target, to, by, note) {
      target.history.push({ at: iso(Date.now()), from: target.state, to, by, note });
      target.state = to;
    },
  };
  for (const entry of store.state.active) fake.results.set(entry.run_id, { run_id: entry.run_id, status: "running" });
  const factory = {
    config, store, issues, workers, fake, policy: { stall_minutes: 10 }, paused: false, lastError: "", flowsChanged: false, refresh: null, errorRun: null,
    defParams: { doctor: ["symptom", "run_id", "run_def", "issue", "tail"] },
    defsRead: 0,
    async loadDefs() { this.defsRead += 1; },
    log() {}, setup: () => [], idleReason: () => null, laneBusy: () => false, repo: { needsSync: () => false }, syncProblem: () => "",
    budget: () => ({ exhausted: false }),
    needsDef: (def) => def in factory.defParams,
    parseResult: (run) => JSON.parse(run.result_text),
    // A build that succeeds is done with; what its patch holds is not this test's.
    async settleBuild(target) { await store.transition(target, "built", "factory", "built"); },
    runs: { keyForRunId: () => null }, // no journal: silent since the start
  };
  factory.dispatch = (...args) => Factory.prototype.dispatch.apply(factory, args);
  for (const topic of [doctor, settle, shutdown, watchdog, workflows]) {
    for (const [name, fn] of Object.entries(topic)) if (typeof fn === "function" && !(name in factory)) factory[name] = (...args) => fn(factory, ...args);
  }
  return factory;
}

// The watchdog's pass, the doctor's finding, and the ticks that settle it.
async function treat(factory, result) {
  await factory.watch(stalled);
  await factory.consultDoctor(stalled);
  const entry = factory.store.state.active.find((item) => item.doctor_for);
  assert.ok(entry, "the doctor is called");
  factory.fake.results.set(entry.run_id, { run_id: entry.run_id, status: "succeeded", result_text: JSON.stringify(result) });
  await tick(factory);
  await tick(factory);
  return entry;
}

async function tick(factory) {
  for (const item of [...factory.store.state.active]) await factory.settle(item);
  await factory.workers.retire(factory.store.state.active);
}

const wedged = { action: "restart_worker", diagnosis: "The worker no longer starts processes.", details: "" };

test("restart_worker cancels only the hung run; the other finishes on the old container, which then stops", async (t) => {
  const factory = await fakeFactory(t);
  const { workers, fake } = factory;
  const old = workers.agent;
  // Changed workflows not applied yet: the fresh container loads them.
  factory.flowsChanged = true;
  await treat(factory, wedged);

  assert.deepEqual(fake.cancelled, [{ id: "build-run-1", container: old.container }], "only the hung run is cancelled");
  assert.deepEqual(fake.restarted, [], "no worker restarts");
  const [hung, healthy] = factory.issues;
  assert.equal(hung.state, "ready");
  assert.equal(hung.history.at(-1).note, "Dr. Watson cancelled build run build-ru and moved new work to a fresh agent container, so the build starts again (fix 1 of 2): the worker no longer starts processes.");
  assert.notEqual(workers.agent, old, "new work goes to a fresh container");
  assert.equal(workers.for("build"), workers.agent);
  assert.equal(workers.byRun(factory.store.state.active[0]), old, "the other run stays where it started");
  assert.equal(healthy.state, "building");
  assert.deepEqual(fake.stopped, [], "the old container serves the run in flight");
  assert.equal(factory.flowsChanged, false, "the change waiting for a container is applied");
  assert.equal(factory.defsRead, 1, "and the defs are read again");
  await factory.applyFlowChanges(stalled);
  assert.equal(fake.made, 2, "no second fresh container for the same workflows");

  fake.results.set("build-run-2", { run_id: "build-run-2", status: "succeeded", result_text: "{}" });
  await tick(factory);
  assert.equal(healthy.state, "built", "the other issue's run ran to completion");
  assert.deepEqual(fake.stopped, [old.container], "the old container stops once its last run settles");
  assert.ok(fake.docker.some((args) => args[0] === "stop" && args[1] === old.container), "and Docker is told to stop it");
  assert.deepEqual(workers.retired, []);
  assert.deepEqual(workers.problems(), []);
});

test("a fresh container that cannot start leaves the old one serving, with no workflow-load problem", async (t) => {
  const factory = await fakeFactory(t);
  const { workers, fake } = factory;
  const old = workers.agent;
  fake.failStart = true;
  await treat(factory, wedged);

  assert.deepEqual(fake.cancelled.map((item) => item.id), ["build-run-1"]);
  assert.equal(workers.agent, old);
  assert.ok(old.running);
  assert.equal(old.reloadFailed, null);
  assert.equal(old.fallback, null);
  assert.deepEqual(workers.problems(), [], "the workflows loaded: nothing to report about them");
  assert.equal(factory.issues[0].history.at(-1).note, "Dr. Watson cancelled build run build-ru and kept the agent container, since no fresh one could start, so the build starts again (fix 1 of 2): the worker no longer starts processes.");
  assert.equal(factory.issues[1].state, "building");
  assert.deepEqual(fake.stopped, []);
});

test("a worker that does not answer still gets a full restart", async (t) => {
  const factory = await fakeFactory(t);
  const { workers, fake } = factory;
  const old = workers.agent;
  await factory.watch(stalled);
  await factory.consultDoctor(stalled);
  old.wedged = true;
  const entry = factory.store.state.active.find((item) => item.doctor_for);
  fake.results.set(entry.run_id, { run_id: entry.run_id, status: "succeeded", result_text: JSON.stringify(wedged) });
  await tick(factory);
  assert.deepEqual(fake.restarted, [old.container]);
  assert.deepEqual(fake.cancelled, []);
  assert.equal(workers.agent, old, "no fresh container");
  assert.equal(factory.issues[0].thread.at(-1).text, "Dr. Watson restarted the agent worker (container) for build run build-ru, so its runs go back in line: the worker no longer starts processes.");
});

test("with two agent containers the doctor works on the hung run's, which stays up until the doctor settles", async (t) => {
  const factory = await fakeFactory(t);
  const { workers, fake } = factory;
  const old = workers.agent;
  // A workflow change while both builds ran; then the second build of I-0002
  // runs on the fresh container.
  await workers.refreshAgent(["build-run-1"]);
  assert.equal(workers.byRun(factory.store.state.active[0]), old);
  assert.notEqual(workers.byRun(factory.store.state.active[1]), old);

  await factory.watch(stalled);
  await factory.consultDoctor(stalled);
  assert.deepEqual(fake.invoked, [{ def: "doctor", container: old.container }], "on the container of the hung run");
  const entry = factory.store.state.active.find((item) => item.doctor_for);
  assert.equal(workers.byRun(entry), old, "its run is served there");
  assert.equal(factory.issues[0].thread.filter((item) => item.by === "doctor").length, 0, "nothing to say about where it runs");

  fake.results.set("build-run-1", { run_id: "build-run-1", status: "failed", result_text: "killed" });
  await tick(factory);
  assert.deepEqual(fake.stopped, [], "the old container waits for the doctor too");
  fake.results.set(entry.run_id, { run_id: entry.run_id, status: "succeeded", result_text: JSON.stringify({ action: "killed", diagnosis: "npm hung.", details: "" }) });
  await tick(factory);
  await tick(factory);
  assert.equal(factory.issues[0].state, "ready");
  assert.deepEqual(fake.stopped, [old.container], "then it stops");
});

test("with no running container for the run, the doctor works on the newest one and says so", async (t) => {
  const factory = await fakeFactory(t);
  const { workers, fake } = factory;
  const old = workers.agent;
  await workers.refreshAgent(["build-run-1"]);
  old.child = null; // the old container is gone
  await factory.watch(stalled);
  await factory.consultDoctor(stalled);
  assert.deepEqual(fake.invoked, [{ def: "doctor", container: workers.agent.container }]);
  assert.equal(factory.issues[0].thread.at(-1).text, "Dr. Watson found no running container for build run build-ru, so it works on the newest agent container, where that run's processes may not show.");
});
