// The doctor: which hung runs it is handed, and what the control plane does
// with its finding. A fake factory with the real settle, watch and doctor.

import assert from "node:assert/strict";
import { test } from "node:test";

import { WorkerBusy } from "../workers/index.mjs";
import { mergeDecision } from "./gates.mjs";
import * as doctor from "./doctor.mjs";
import * as settle from "./settle.mjs";
import * as watchdog from "./watchdog.mjs";
import { updateInPlace } from "../core/recipe.mjs";

const T0 = Date.parse("2026-11-24T10:00:00Z");
const MINUTE = 60000;
const iso = (ms) => new Date(ms).toISOString();

function fakeFactory({ interventions = 0, defs = true } = {}) {
  const issue = { id: "I-0001", title: "Hung build", state: "building", interventions, thread: [], history: [], runs: [] };
  const issues = [issue];
  // What the worker says of each run.
  const results = new Map([["build-run-1", { run_id: "build-run-1", status: "running" }]]);
  const worker = {
    label: "agent worker",
    calls: [],
    cancelled: [],
    restarts: 0,
    busy: false,
    running: true,
    answers: true,
    async health() { return this.answers ? { ok: true } : null; },
    async getRun(id) { return results.get(id) ?? null; },
    async cancel(id) { this.cancelled.push(id); results.set(id, { run_id: id, status: "cancelled", result_text: "cancelled" }); },
    async restart() { this.restarts += 1; },
  };
  const store = {
    state: { active: [{ run_id: "build-run-1", def: "build", role: "agent", issue: issue.id, stage: "build", started_at: iso(T0) }] },
    activity: [],
    listIssues: () => issues,
    getIssue: (id) => issues.find((item) => item.id === id) ?? null,
    saveIssue() {},
    update(ref, recipe, options) { const target = updateInPlace((id) => this.getIssue?.(id), ref, recipe, options); this.saveIssue?.(target); return target; },
    draft(ref) { return typeof ref === "string" ? this.getIssue?.(ref) : ref; },
    saveState() {},
    logDispatch: (entry) => store.activity.push(entry),
    say: (target, by, kind, text) => target.thread.push({ at: iso(Date.now()), by, kind, text }),
    transition(target, to, by, note) {
      target.history.push({ at: iso(Date.now()), from: target.state, to, by, note });
      target.state = to;
    },
    removeActive(id) { store.state.active = store.state.active.filter((entry) => entry.run_id !== id); },
    createIssue(fields) {
      const created = { id: `I-000${issues.length + 1}`, state: "queued", thread: [], history: [], ...fields };
      issues.push(created);
      return created;
    },
  };
  const factory = {
    store, issue, issues, results, worker, policy: { stall_minutes: 10 }, paused: false, lastError: "", flowsChanged: false, errorRun: null,
    defParams: defs ? { doctor: ["symptom", "run_id", "run_def", "issue", "tail", "readings"] } : { build: [] },
    workers: { byRun: () => worker, for: () => worker, current: () => [], up: () => true, restarting: false },
    log() {}, setup: () => [], idleReason: () => null, laneBusy: () => false, repo: { needsSync: () => false }, syncProblem: () => "",
    budget: () => ({ exhausted: false }),
    needsDef: (def) => def in factory.defParams,
    parseResult: (run) => JSON.parse(run.result_text),
    async dispatch(def, args, link) {
      if (worker.busy) throw new WorkerBusy("worker is at its concurrency limit");
      worker.calls.push({ def, args });
      const run = { run_id: `doctor-run-${worker.calls.length}` };
      results.set(run.run_id, { ...run, status: "running" });
      store.state.active.push({ run_id: run.run_id, def, role: "agent", started_at: iso(T0 + 11 * MINUTE), ...link });
      return run;
    },
  };
  factory.runs = { keyForRunId: () => null }; // no journal: silent since the start
  for (const topic of [doctor, settle, watchdog]) {
    for (const [name, fn] of Object.entries(topic)) if (typeof fn === "function") factory[name] = (...args) => fn(factory, ...args);
  }
  return factory;
}

// The watchdog's pass at `now`, then the doctor's.
async function pass(factory, now) {
  await factory.watch(now);
  await factory.consultDoctor(now);
}

// The doctor's run ends with `result`, and the tick settles everything.
async function finish(factory, result) {
  const entry = factory.store.state.active.find((item) => item.doctor_for);
  factory.results.set(entry.run_id, { run_id: entry.run_id, status: "succeeded", result_text: JSON.stringify(result) });
  for (const item of [...factory.store.state.active]) await factory.settle(item);
  for (const item of [...factory.store.state.active]) await factory.settle(item);
}

const stalled = T0 + 11 * MINUTE;

test("a stalled build goes to the doctor once, with its symptom, journal tail and def", async () => {
  const factory = fakeFactory();
  await pass(factory, stalled);
  assert.equal(factory.worker.calls.length, 1);
  const [{ def, args }] = factory.worker.calls;
  assert.equal(def, "doctor");
  assert.deepEqual(Object.keys(args), ["symptom", "run_id", "run_def", "issue", "tail"]);
  assert.match(args.symptom, /^No new event from build run build-ru for 11 minutes\.$/);
  assert.equal(args.run_id, "build-run-1");
  assert.equal(args.run_def, "build");
  assert.equal(factory.issue.interventions, 1, "a doctor call is a fix");
  await pass(factory, stalled + MINUTE);
  assert.equal(factory.worker.calls.length, 1, "once per run");
});

test("killed: the run is cancelled when the doctor settles, and its stage starts again", async () => {
  const factory = fakeFactory();
  await pass(factory, stalled);
  // The kill ended the build before the doctor's run settled: it waits for the finding.
  factory.results.set("build-run-1", { run_id: "build-run-1", status: "failed", result_text: "prompt failed" });
  await factory.settle(factory.store.state.active[0]);
  assert.equal(factory.issue.state, "building", "the build waits for the doctor's finding");
  await finish(factory, { action: "killed", diagnosis: "The test runner waits on stdin.", details: "killed 42 (npm test)" });
  assert.deepEqual(factory.worker.cancelled, ["build-run-1"]);
  assert.equal(factory.issue.state, "ready");
  const note = factory.issue.history.at(-1);
  assert.equal(note.by, "doctor");
  assert.equal(note.note, "Dr. Watson killed a hung process of build run build-ru, so the build starts again (fix 1 of 2): the test runner waits on stdin.");
  assert.deepEqual(factory.store.state.active, []);
});

test("cancel_run, open_issue and restart_worker are carried out by the control plane", async () => {
  const cancel = fakeFactory();
  await pass(cancel, stalled);
  await finish(cancel, { action: "cancel_run", diagnosis: "The agent loops on one file.", details: "" });
  assert.deepEqual(cancel.worker.cancelled, ["build-run-1"]);
  assert.equal(cancel.issue.state, "attention");
  assert.equal(cancel.issue.failed_from, "ready");
  assert.match(cancel.issue.error, /^Dr. Watson cancelled build run build-ru: The agent loops on one file\./);
  assert.equal(cancel.issue.history.at(-1).note, "Dr. Watson cancelled build run build-ru, so it waits for you: the agent loops on one file.");

  const file = fakeFactory();
  await pass(file, stalled);
  await finish(file, { action: "open_issue", diagnosis: "The build flow never times out its check.", details: "build.jh runs the check without a limit." });
  const filed = file.issues.filter((item) => item.fingerprint === "doctor:build");
  assert.equal(filed.length, 1, "one issue");
  assert.match(filed[0].title, /^Dr. Watson: The build flow never times out its check\./);
  assert.match(filed[0].body, /build\.jh runs the check without a limit\./);
  assert.equal(file.issue.state, "attention");
  assert.match(file.issue.history.at(-1).note, new RegExp(`cancelled build run build-ru and filed ${filed[0].id}, so it waits for you`));

  // A worker that does not answer at all restarts, as a whole (doctor-worker.test.mjs has the rest).
  const restart = fakeFactory();
  await pass(restart, stalled);
  restart.worker.answers = false;
  await finish(restart, { action: "restart_worker", diagnosis: "The worker no longer answers.", details: "" });
  assert.equal(restart.worker.restarts, 1);
  assert.deepEqual(restart.worker.cancelled, []);
  assert.equal(restart.issue.thread.at(-1).text, "Dr. Watson restarted the agent worker for build run build-ru, so its runs go back in line: the worker no longer answers.");
  assert.ok(restart.store.activity.some((entry) => entry.by === "doctor" && entry.issue === "I-0001"), "in Activity too");
});

test("your cancel while the doctor works stands over its finding", async () => {
  const factory = fakeFactory();
  await pass(factory, stalled);
  factory.store.state.active[0].cancelled_by = "human";
  await factory.worker.cancel("build-run-1");
  await finish(factory, { action: "killed", diagnosis: "npm hung.", details: "" });
  assert.equal(factory.issue.state, "attention");
  assert.match(factory.issue.history.at(-1).note, /cancelled by you/);
});

test("none leaves the run alone; an unknown action counts as none", async () => {
  const factory = fakeFactory();
  await pass(factory, stalled);
  await finish(factory, { action: "reboot", diagnosis: "The suite is just slow.", details: "" });
  assert.equal(factory.issue.state, "building");
  assert.deepEqual(factory.worker.cancelled, []);
  assert.equal(factory.issue.thread.at(-1).text, "Dr. Watson looked at build run build-ru and left it running: the suite is just slow.");
});

test("a third failure does not call the doctor: the issue goes to attention with its last finding", async () => {
  const factory = fakeFactory({ interventions: 2 });
  factory.issue.history.push({ at: iso(T0), by: "doctor", note: "Dr. Watson killed a hung process of build run old, so the build starts again (fix 2 of 2): npm hung." });
  await pass(factory, stalled);
  assert.equal(factory.worker.calls.length, 0, "refused beyond 2 interventions");
  assert.equal(factory.issue.state, "attention");
  assert.match(factory.issue.error, /after 2 fixes in a row, so the watchdog stopped/);
  assert.match(factory.issue.error, /Dr. Watson's last finding: Dr. Watson killed a hung process of build run old.*npm hung\.$/);
  assert.deepEqual(factory.worker.cancelled, ["build-run-1"], "the hung run does not keep its slot");
});

test("a missing doctor def is a note, not an error; a full worker is tried again", async () => {
  const missing = fakeFactory({ defs: false, interventions: 2 });
  await pass(missing, stalled);
  assert.equal(missing.worker.calls.length, 0);
  assert.equal(missing.issue.state, "building", "the stall is only reported");

  const busy = fakeFactory();
  busy.worker.busy = true;
  await pass(busy, stalled);
  assert.equal(busy.issue.interventions, 0, "not counted while it could not start");
  busy.worker.busy = false;
  await pass(busy, stalled + MINUTE);
  assert.equal(busy.worker.calls.length, 1);
});

test("a run whose silence overlaps a pause is never handed to the doctor", async () => {
  const pauses = [{ start: T0 + 2 * MINUTE, ms: 60 * MINUTE, end: T0 + 62 * MINUTE, grace_end: T0 + 67 * MINUTE }];
  const symptom = (since) => ({ quiet_since: iso(since) });
  assert.equal(doctor.overlapsPause(pauses, symptom(T0), T0 + 80 * MINUTE), true, "the silence spans the sleep");
  assert.equal(doctor.overlapsPause(pauses, symptom(T0 + 64 * MINUTE), T0 + 66 * MINUTE), true, "within the grace period");
  assert.equal(doctor.overlapsPause(pauses, symptom(T0 + 67 * MINUTE), T0 + 80 * MINUTE), false);

  // Through the watchdog: a pause noted between two ticks, then its grace.
  const factory = fakeFactory();
  factory.config = { tickMs: 5000 };
  factory.policy.pause_grace_minutes = 5;
  await factory.watch(T0 + MINUTE, 0);
  await factory.watch(T0 + 61 * MINUTE, 5000);
  await factory.consultDoctor(T0 + 61 * MINUTE);
  await pass(factory, T0 + 70 * MINUTE);
  assert.equal(factory.worker.calls.length, 0, "silence counts from the end of the grace period");
  // A symptom whose silence overlaps the pause, however it came about.
  factory.watchdogState.symptoms = [{ type: "stalled", run_id: "build-run-1", issue: "I-0001", text: "No new event.", tail: [], quiet_since: iso(T0) }];
  await factory.consultDoctor(T0 + 72 * MINUTE);
  assert.equal(factory.worker.calls.length, 0);
  // Silent for stall_minutes after the grace period: a real stall.
  await pass(factory, T0 + 77 * MINUTE);
  assert.equal(factory.worker.calls.length, 1);
});

// The run's output as RunsReader.output gives it; `grow()` adds to it.
function printing(factory, at = T0) {
  const output = { bytes: 100, at };
  factory.runs = { keyForRunId: () => "key", journal: () => null, output: () => ({ ...output }) };
  return { grow: () => { output.bytes += 50; } };
}

test("a run that printed within the window is left running: none, no fix, nothing killed", async () => {
  const factory = fakeFactory();
  const run = printing(factory);
  await pass(factory, stalled - 2 * MINUTE);
  run.grow();
  await pass(factory, stalled);
  assert.equal(factory.worker.calls.length, 0, "no doctor");
  assert.equal(factory.issue.interventions, 0, "no fix spent");
  assert.deepEqual(factory.worker.cancelled, []);
  assert.equal(factory.issue.thread.at(-1).text, "Dr. Watson looked at build run build-ru and left it running: the agent is producing output.");
  await pass(factory, stalled + MINUTE);
  assert.equal(factory.issue.thread.filter((item) => item.by === "doctor").length, 1, "said once per run");
  assert.equal(factory.worker.calls.length, 0, "still within the window");

  // Two minutes with nothing printed: as before, the doctor is called.
  await pass(factory, stalled + 2 * MINUTE + 1);
  assert.equal(factory.worker.calls.length, 1);
  assert.equal(factory.issue.interventions, 1);
});

test("the window can be set, and a run with its fixes used up is not cancelled while it prints", async () => {
  const factory = fakeFactory({ interventions: 2 });
  const run = printing(factory);
  await pass(factory, stalled - 5 * MINUTE);
  run.grow();
  await pass(factory, stalled);
  assert.equal(factory.issue.state, "building");
  assert.deepEqual(factory.worker.cancelled, []);
  const later = stalled + 1.5 * MINUTE;
  await pass(factory, later);
  assert.equal(factory.issue.state, "building", "printed within the default two minutes");
  await factory.consultDoctor(later, MINUTE);
  assert.equal(factory.issue.state, "attention", "nothing printed in a one-minute window");
  assert.deepEqual(factory.worker.cancelled, ["build-run-1"]);
});

test("a run that printed while the doctor worked is not cancelled, whatever the doctor did; a still capture is", async () => {
  const cancel = fakeFactory();
  const run = printing(cancel);
  await pass(cancel, stalled);
  assert.equal(cancel.worker.calls.length, 1);
  run.grow();
  await finish(cancel, { action: "cancel_run", diagnosis: "The agent loops.", details: "" });
  assert.deepEqual(cancel.worker.cancelled, []);
  assert.equal(cancel.issue.state, "building");
  assert.equal(cancel.issue.thread.at(-1).text, "Dr. Watson looked at build run build-ru and left it running: the agent is producing output.");

  // A killed or cleaned result is treated as none when the capture grew.
  for (const action of ["killed", "cleaned"]) {
    const grown = fakeFactory();
    const growing = printing(grown);
    await pass(grown, stalled);
    growing.grow();
    await finish(grown, { action, diagnosis: "npm hung.", details: "", output_checked: { bytes: 150, at: T0 } });
    assert.deepEqual(grown.worker.cancelled, [], action);
    assert.equal(grown.issue.state, "building");
    assert.equal(grown.issue.thread.at(-1).text, "Dr. Watson looked at build run build-ru and left it running: the agent is producing output.");

    const still = fakeFactory();
    const quiet = printing(still);
    await pass(still, stalled);
    // The kill's own output is not growth: it came after the reading.
    quiet.grow();
    await finish(still, { action, diagnosis: "npm hung.", details: "", output_checked: { bytes: 100, at: T0 } });
    assert.deepEqual(still.worker.cancelled, ["build-run-1"], action);
    assert.equal(still.issue.state, "ready");
  }
});

test("I-0245's fix spent by the doctor on a printing build is given back once", async () => {
  const history = [];
  const make = (title) => ({ id: "I-0245", title, state: "rejected", interventions: 1, history });
  let issue = make("Health-check the factory after a restart and roll back on failure");
  const factory = {
    store: {
      getIssue: (id) => (id === issue.id ? issue : null),
      update(ref, recipe, options) { const target = updateInPlace((id) => this.getIssue?.(id), ref, recipe, options); this.saveIssue?.(target); return target; },
      draft(ref) { return typeof ref === "string" ? this.getIssue?.(ref) : ref; },
      transition(target, to, by, note) { target.history.push({ from: target.state, to, by, note }); target.state = to; },
    },
  };
  assert.equal(await doctor.restoreWrongFix(factory), true);
  assert.equal(issue.interventions, 0);
  assert.equal(issue.state, "rejected");
  assert.match(history[0].note, /printing, not hung, so its count of fixes went back to 0\.$/);
  issue.interventions = 1;
  assert.equal(await doctor.restoreWrongFix(factory), false, "once");
  assert.equal(issue.interventions, 1);
  issue = { ...make("Another ledger's I-0245"), history: [] };
  assert.equal(await doctor.restoreWrongFix(factory), false, "another ledger's I-0245 is left alone");
  assert.equal(issue.interventions, 1);
});

async function filedFor(origin, setup = () => {}) {
  const factory = fakeFactory();
  Object.assign(factory.issue, origin);
  setup(factory);
  await pass(factory, stalled);
  await finish(factory, { action: "open_issue", diagnosis: "The build flow never times out.", details: "x" });
  return { factory, filed: factory.issues.filter((item) => item.fingerprint === "doctor:build") };
}

test("an issue the doctor files keeps the untrusted and audit marks of the treated issue", async () => {
  const { factory, filed } = await filedFor({ external: { trusted: false } });
  assert.equal(filed[0].untrusted, "I-0001");
  const decision = mergeDecision(
    { policy: { min_safety: 8, auto_land: "low", auto_land_max_lines: 200, sensitive_paths: [] } },
    { ...filed[0], type: "change", safety: 10, external: null, audited: filed[0].audited ?? "", review: { status: "approve" }, patch: { check: "passed" } },
    { lines: 4, paths: ["src/a.js"] },
  );
  assert.equal(decision.auto, false);
  assert.ok(factory.issues.length > 1);

  const passed = await filedFor({ untrusted: "I-0009", audited: "I-0008" });
  assert.equal(passed.filed[0].untrusted, "I-0009");
  assert.equal(passed.filed[0].audited, "I-0008");

  const trusted = await filedFor({ external: { trusted: true } });
  assert.ok(!trusted.filed[0].untrusted);
  assert.ok(!trusted.filed[0].audited);
});

test("a comment on an open doctor issue marks it too", async () => {
  const { filed } = await filedFor({ external: { trusted: false } }, (factory) => {
    factory.issues.push({ id: "I-0007", state: "queued", fingerprint: "doctor:build", thread: [], history: [] });
  });
  assert.equal(filed.length, 1);
  assert.equal(filed[0].id, "I-0007");
  assert.equal(filed[0].untrusted, "I-0001");
  assert.equal(filed[0].thread.at(-1).kind, "comment");
});
