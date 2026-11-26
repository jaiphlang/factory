// The watchdog reads each run's journal without counting jaiph's heartbeats,
// says each symptom once, and fixes what it can: a worker whose restart
// failed, a run whose worker is gone, an issue in flight with no run.
// A machine that slept is told apart from a stall with a fake clock.

import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { CheckSlots, RunsReader } from "../workspace/index.mjs";
import { printedSince } from "./liveness.mjs";
import { needsAttention } from "./settle.mjs";
import { measurePause, pauseThreshold } from "./pause.mjs";
import { ORPHAN_GRACE_MS, checkWait, journalActivity, lastPause, symptoms, watch } from "./watchdog.mjs";

const T0 = Date.parse("2026-11-24T10:00:00Z");
const at = (minutes) => new Date(T0 + minutes * 60000).toISOString().replace(/\.\d+Z$/, "Z");
const beat = (minutes, seconds) => ({ type: "LOGWARN", ts: at(minutes), message: `prompt claude: no new output for ${seconds}s` });
const step = (minutes) => ({ type: "STEP_START", ts: at(minutes), name: "build" });

function fakeFactory({ issues = [], active = [], runs = { keyForRunId: () => null }, workers } = {}) {
  const store = {
    state: { active },
    listIssues: () => issues,
    getIssue: (id) => issues.find((issue) => issue.id === id) ?? null,
    activity: [],
    logDispatch: (entry) => store.activity.push(entry),
    say: (issue, by, kind, text) => issue.thread.push({ by, kind, text }),
    transition(issue, to, by, note) {
      issue.history.push({ from: issue.state, to, by, note });
      issue.state = to;
    },
    removeActive(runId) {
      store.state.active = store.state.active.filter((entry) => entry.run_id !== runId);
    },
  };
  const factory = {
    store, runs, policy: { stall_minutes: 10 }, paused: false, lastError: "", flowsChanged: false, errorRun: null,
    workers: workers ?? { current: () => [], byRun: () => null, restarting: false },
    log() {}, setup: () => [], idleReason: () => null, laneBusy: () => false, repo: { needsSync: () => false }, syncProblem: () => "",
  };
  factory.needsAttention = (issue, from, message, note) => needsAttention(factory, issue, from, message, note);
  return factory;
}

const issue = (id, state) => ({ id, state, title: id, thread: [], history: [] });

// A runs directory with one journal: RUN_START, then `events`. `add`
// appends events, as the run would.
function journal(runId, events) {
  const dir = mkdtempSync(join(tmpdir(), "watchdog-runs-"));
  const run = join(dir, "2026-11-24", "10-00-00-factory.jh");
  mkdirSync(run, { recursive: true });
  const lines = [{ type: "RUN_START", def: "build", source: "factory.jh", ts: at(0), run_id: runId }, ...events];
  const file = join(run, "run_summary.jsonl");
  const add = (more) => appendFileSync(file, more.map((line) => `${JSON.stringify(line)}\n`).join(""));
  writeFileSync(file, "");
  add(lines);
  const reader = new RunsReader(dir);
  reader.add = add;
  return reader;
}

test("heartbeats are not activity; a growing count is the agent's own silence", () => {
  const activity = journalActivity([step(0), beat(3, 183), beat(6, 363)]);
  assert.equal(activity.last_at, T0);
  assert.equal(activity.silent_s, 363);
  assert.equal(activity.growing, true);
  assert.equal(journalActivity([step(0), beat(3, 183), step(4)]).silent_s, 0, "a real event ends the silence");
});

test("a journal that only has heartbeats for 12 minutes is flagged once, on Activity and the issue", async () => {
  const building = issue("I-0001", "building");
  const runs = journal("run-1", [step(0), beat(3, 183), beat(6, 363), beat(9, 543)]);
  const factory = fakeFactory({ issues: [building], runs, active: [{ run_id: "run-1", def: "build", issue: "I-0001", stage: "build", started_at: at(0) }] });

  await watch(factory, T0 + 9 * 60000);
  assert.deepEqual(symptoms(factory), [], "nine minutes of silence is under the limit");
  runs.add([beat(12, 723)]);
  await watch(factory, T0 + 12.5 * 60000);
  const [stalled] = symptoms(factory);
  assert.equal(stalled.type, "stalled");
  assert.equal(stalled.issue, "I-0001");
  assert.match(stalled.text, /^No new event from build run run-1 for 13 minutes, and its agent has printed nothing for 12 minutes\.$/);
  assert.ok(stalled.tail.some((line) => /no new output for 723s/.test(line)), "the doctor gets the journal's tail");
  await watch(factory, T0 + 13 * 60000);
  assert.equal(factory.store.activity.length, 1, "said once while the run is in flight");
  assert.equal(building.thread[0].text, stalled.text, "the same one sentence on the issue");
  assert.equal(factory.store.activity[0].note, stalled.text);
  assert.equal(building.state, "building", "a stall is diagnosed, not fixed here");
});

test("a run with recent real events is not flagged", async () => {
  const runs = journal("run-2", [step(0), beat(3, 183), step(8)]);
  const factory = fakeFactory({ runs, active: [{ run_id: "run-2", def: "triage", stage: "triage", started_at: at(0) }] });
  await watch(factory, T0 + 12 * 60000);
  assert.deepEqual(symptoms(factory), []);
});

test("an orphan goes back in line after the grace; the third time it goes to attention", async () => {
  const orphan = issue("I-0002", "reviewing");
  const factory = fakeFactory({ issues: [orphan] });
  for (const round of [1, 2, 3]) {
    const t = T0 + round * 10 * ORPHAN_GRACE_MS;
    orphan.state = "reviewing";
    await watch(factory, t);
    assert.equal(orphan.state, "reviewing", "within the grace a start may still be being recorded");
    await watch(factory, t + ORPHAN_GRACE_MS);
  }
  assert.deepEqual(orphan.history.map((entry) => entry.to), ["built", "built", "attention"]);
  assert.match(orphan.history[0].note, /^The issue was reviewing with no agent review run in flight, so the watchdog put it back in line \(fix 1 of 2\)\.$/);
  assert.equal(orphan.history[0].by, "watchdog");
  assert.equal(orphan.failed_from, "built");
  assert.match(orphan.error, /in flight after 2 fixes in a row, so the watchdog stopped and left it for you to retry or reject\.$/);
  await watch(factory, T0 + 100 * ORPHAN_GRACE_MS);
  assert.equal(orphan.history.length, 3, "nothing more is done");
});

test("a landing with no run waits for a human: it may have committed", async () => {
  const landing = issue("I-0003", "landing");
  const factory = fakeFactory({ issues: [landing] });
  await watch(factory, T0);
  await watch(factory, T0 + ORPHAN_GRACE_MS);
  assert.equal(landing.state, "attention");
  assert.equal(landing.failed_from, "approved");
});

test("a worker whose restart failed is started again, at most once a minute", async () => {
  let fail = true;
  const worker = { role: "agent", label: "agent worker (container)", down: true, startError: "exited before listening" };
  worker.start = async () => {
    if (fail) throw new Error("agent worker (container) exited with code 1 before listening:\nboom");
    worker.down = false;
  };
  const factory = fakeFactory({ workers: { current: () => [worker], byRun: () => worker, restarting: false } });
  await watch(factory, T0);
  assert.equal(symptoms(factory)[0].type, "worker_down");
  fail = false;
  await watch(factory, T0 + 30000);
  assert.equal(worker.down, true, "no second try within the minute");
  await watch(factory, T0 + 61000);
  assert.equal(worker.down, false);
  assert.deepEqual(symptoms(factory), []);
  assert.match(factory.store.activity.at(-1).note, /its own restart failed, so the watchdog started it again/);
});

test("a run on a retired worker that is gone is cleared and its issue goes back in line", async () => {
  const building = issue("I-0004", "building");
  const retired = { down: true };
  const factory = fakeFactory({
    issues: [building],
    active: [{ run_id: "run-4", def: "build", issue: "I-0004", stage: "build", started_at: at(0) }],
    workers: { current: () => [], byRun: () => retired, restarting: false },
  });
  await watch(factory, T0 + 60000);
  assert.deepEqual(factory.store.state.active, []);
  assert.equal(building.state, "ready");
  assert.match(building.history[0].note, /^The worker running build run run-4 is gone, so the watchdog cleared the run and put the issue back in line \(fix 1 of 2\)\.$/);
  assert.equal(building.interventions, 1);
});

const MINUTE = 60000;
const iso = (minutes) => new Date(T0 + minutes * MINUTE).toISOString();

test("a gap over the threshold is a pause; the monotonic clock tells sleep from a slow tick", () => {
  const last = { wall: T0, mono: 1000 };
  const after = (wall, mono) => measurePause(last, { wall: T0 + wall, mono: 1000 + mono }, 5000);
  assert.equal(pauseThreshold(5000), 2 * MINUTE, "never under two minutes");
  assert.equal(pauseThreshold(60000), 3 * MINUTE, "three tick intervals");
  assert.equal(measurePause(null, last, 5000), 0, "the first tick after a start knows no pause");
  assert.equal(after(90000, 90000), 0, "a slow tick under the threshold is not a pause");
  assert.equal(after(60 * MINUTE, 2000), 60 * MINUTE - 2000, "asleep (macOS): the time the monotonic clock did not count");
  assert.equal(after(60 * MINUTE, 3000), 60 * MINUTE - 3000, "a wall clock jump reads the same");
  assert.equal(after(10 * MINUTE, 10 * MINUTE), 10 * MINUTE, "the monotonic clock ran on: the wall gap");
  assert.equal(after(-60 * MINUTE, 5000), 0, "a wall clock set back is no pause");
});

// A factory whose ticks a fake clock drives, every 30 seconds: `to(m)`
// ticks up to minute m; `sleep(m)` jumps the wall clock m minutes while
// the monotonic clock stands still, as on macOS.
function clocked(factory) {
  let wall = T0;
  let mono = 0;
  return {
    async to(minute) {
      while (wall < T0 + minute * MINUTE) {
        wall += 30000;
        mono += 30000;
        await watch(factory, wall, mono);
      }
    },
    async sleep(minutes) {
      wall += minutes * MINUTE;
      mono += 1000;
      await watch(factory, wall, mono);
    },
  };
}

test("an hour asleep flags no run; stall checks resume after the grace period and catch a real stall", async () => {
  const building = issue("I-0005", "building");
  const runs = journal("run-5", [step(0), beat(3, 183)]);
  const factory = fakeFactory({ issues: [building], runs, active: [{ run_id: "run-5", def: "build", issue: "I-0005", stage: "build", started_at: at(0) }] });
  const clock = clocked(factory);
  await clock.to(9);
  await clock.sleep(60);
  assert.deepEqual(factory.store.activity.map((entry) => entry.note), [
    "The machine was asleep or paused for 60 minutes, so the watchdog leaves that time out of its stall checks and resumes them in 5 minutes.",
  ]);
  assert.deepEqual(lastPause(factory), { start: iso(9 + 1 / 60), minutes: 60, grace_end: iso(74) });

  // jaiph's heartbeats after the wake count the sleep too: no evidence.
  runs.add([beat(70, 3780), beat(73, 3960)]);
  await clock.to(83.5);
  assert.deepEqual(symptoms(factory), [], "silence counts from the end of the grace period, never across the pause");
  await clock.to(84);
  const [stalled] = symptoms(factory);
  assert.equal(stalled.type, "stalled");
  assert.equal(stalled.text, "No new event from build run run-5 for 10 minutes.");
  assert.equal(stalled.since, iso(84), "the silence it reports began after the pause and its grace period");
  assert.equal(factory.store.activity.length, 2, "the pause is said once");
});

test("a run that goes on after the wake is not flagged, and its stage deadline moves on by the pause", async () => {
  const runs = journal("run-6", [step(0)]);
  const factory = fakeFactory({ runs, active: [{ run_id: "run-6", def: "triage", stage: "triage", started_at: at(0) }] });
  const clock = clocked(factory);
  await clock.to(20);
  await clock.sleep(60);
  runs.add([step(82), step(86)]);
  await clock.to(89.5);
  assert.deepEqual(symptoms(factory), [], "under 30 minutes of triage, the hour asleep left out");
  await clock.to(90);
  assert.deepEqual(symptoms(factory).map((symptom) => symptom.type), ["overtime"]);
  assert.match(symptoms(factory)[0].text, /has run for 30 minutes, past its stage's limit of 30\.$/);
});

test("a pass outside the tick, with no monotonic reading, measures no pause", async () => {
  const factory = fakeFactory();
  await watch(factory, T0, 0);
  await watch(factory, T0 + 60 * MINUTE);
  await watch(factory, T0 + 30000, 30000);
  assert.equal(lastPause(factory), null);
});

// Inside a prompt the journal is quiet while the agent works: its output
// and jaiph's heartbeat tell. `prompting(runId)` is a journal whose agent
// is at work since minute 0, and its capture, which `print(m)` grows at
// minute m (with the file's time set to match).
const promptStart = (minutes) => [
  { type: "STEP_START", ts: at(minutes), kind: "prompt", name: "claude", out_file: "/elsewhere/000003-prompt__prompt.out" },
  { type: "PROMPT_START", ts: at(minutes), backend: "claude" },
];

function prompting(runId, events = []) {
  const runs = journal(runId, [step(0), ...promptStart(0), ...events]);
  const capture = join(runs.dir, "2026-11-24", "10-00-00-factory.jh", "000003-prompt__prompt.out");
  runs.print = (minutes) => {
    appendFileSync(capture, `line at minute ${minutes}\n`);
    utimesSync(capture, (T0 + minutes * MINUTE) / 1000, (T0 + minutes * MINUTE) / 1000);
  };
  return runs;
}

test("a run is at a prompt from PROMPT_START to PROMPT_END", () => {
  assert.equal(journalActivity([step(0), ...promptStart(1), beat(4, 180)]).prompting, true);
  assert.equal(journalActivity([step(0), ...promptStart(1), { type: "PROMPT_END", ts: at(5) }]).prompting, false);
  assert.equal(journalActivity([step(0)]).prompting, false);
});

const building = (runId) => ({ run_id: runId, def: "build", issue: "I-0010", stage: "build", started_at: at(0) });

test("a prompt that prints for 30 minutes with no journal event is never flagged", async () => {
  // jaiph's heartbeat from a silent spell before the output came is out of date.
  const runs = prompting("run-10", [beat(3, 180)]);
  const factory = fakeFactory({ issues: [issue("I-0010", "building")], runs, active: [building("run-10")] });
  const clock = clocked(factory);
  for (let minute = 4; minute <= 30; minute += 1) {
    runs.print(minute);
    await clock.to(minute + 0.5);
    assert.deepEqual(symptoms(factory), [], `not flagged at minute ${minute}`);
  }
  assert.equal(factory.store.activity.length, 0);
});

test("in a prompt, a heartbeat of 900 seconds is a stall at stall_minutes 10", async () => {
  const runs = prompting("run-11");
  const factory = fakeFactory({ issues: [issue("I-0010", "building")], runs, active: [building("run-11")] });
  runs.add([beat(5, 900)]);
  await watch(factory, T0 + 5.5 * MINUTE);
  const [stalled] = symptoms(factory);
  assert.equal(stalled?.type, "stalled");
  assert.equal(stalled.text, "The agent of build run run-11 has printed nothing for 15 minutes.");
});

test("in a prompt, a growing heartbeat is flagged once it reaches stall_minutes", async () => {
  const runs = prompting("run-12");
  runs.print(0);
  const factory = fakeFactory({ issues: [issue("I-0010", "building")], runs, active: [building("run-12")] });
  runs.add([beat(3, 183), beat(6, 363), beat(9, 543)]);
  await watch(factory, T0 + 9.5 * MINUTE);
  assert.deepEqual(symptoms(factory), [], "under the limit, growing or not");
  runs.add([beat(12, 723)]);
  await watch(factory, T0 + 12.5 * MINUTE);
  assert.equal(symptoms(factory)[0]?.text, "The agent of build run run-12 has printed nothing for 13 minutes.");
});

test("in a prompt with no heartbeat, output that stops growing is flagged after stall_minutes", async () => {
  const runs = prompting("run-13");
  const factory = fakeFactory({ issues: [issue("I-0010", "building")], runs, active: [building("run-13")] });
  const clock = clocked(factory);
  runs.print(1);
  await clock.to(10.5);
  assert.deepEqual(symptoms(factory), [], "printed nine and a half minutes ago");
  await clock.to(11);
  const [stalled] = symptoms(factory);
  assert.equal(stalled?.text, "The agent of build run run-13 has printed nothing for 10 minutes.");
  assert.equal(stalled.quiet_since, iso(1), "the silence began with the last output");
});

test("a run waiting for a check slot is not stalled; its silence counts from the end of the wait", async () => {
  const runs = journal("run-9", [step(0), { type: "STEP_START", ts: at(1), name: "run_check" }]);
  const slots = new CheckSlots(join(mkdtempSync(join(tmpdir(), "watchdog-slots-")), ".check-slots"));
  slots.setLimit(1);
  const holder = slots.entry("I-0001", "another-run");
  const waiter = slots.entry("I-0009", runs.keyForRunId("run-9"));
  assert.equal(slots.tryTake(holder).taken, true);
  assert.equal(slots.tryTake(waiter).taken, false);
  const factory = fakeFactory({ runs, active: [{ run_id: "run-9", def: "build", issue: "I-0009", stage: "build", started_at: at(0) }] });
  factory.slots = slots;

  await watch(factory, T0 + 30 * 60000);
  assert.deepEqual(symptoms(factory), [], "30 minutes in line for a slot at stall_minutes 10");
  assert.equal(checkWait(factory, "run-9", T0 + 30 * 60000), "waiting for a check slot: 1 of 1 in use by I-0001", "the note names the holder");
  assert.equal(printedSince(factory, "run-9", T0 + 29 * 60000, T0 + 30 * 60000), true, "the doctor sees it alive too");

  slots.release(holder);
  assert.equal(slots.tryTake(waiter).taken, true);
  await watch(factory, T0 + 39 * 60000);
  assert.deepEqual(symptoms(factory), [], "the check itself started at the end of the wait");
  assert.equal(checkWait(factory, "run-9", T0 + 39 * 60000), "");
  await watch(factory, T0 + 41 * 60000);
  assert.equal(symptoms(factory)[0]?.type, "stalled", "silent stall_minutes after the wait: flagged as usual");
  slots.release(waiter);
});

test("the watchdog reads the dispatched run's journal, not a newer nested run with its id", async () => {
  const runs = journal("run-5", [step(0), beat(3, 183), beat(6, 363), beat(9, 543), beat(12, 723)]);
  // The agent's own `jaiph run`, under the same id, writes events now.
  const nested = join(runs.dir, "2026-11-24", "10-12-00-main.jh");
  mkdirSync(nested, { recursive: true });
  writeFileSync(join(nested, "run_summary.jsonl"), [{ type: "RUN_START", def: "main", source: "main.jh", ts: at(12), run_id: "run-5" }, step(12)].map((line) => `${JSON.stringify(line)}\n`).join(""));
  for (const key of [undefined, "2026-11-24~10-00-00-factory.jh"]) {
    const entry = { run_id: "run-5", def: "build", issue: "I-0005", stage: "build", started_at: at(0), ...(key ? { key } : {}) };
    const factory = fakeFactory({ issues: [issue("I-0005", "building")], runs: new RunsReader(runs.dir), active: [entry] });
    await watch(factory, T0 + 12.5 * 60000);
    assert.equal(symptoms(factory)[0]?.type, "stalled", key ? "by the directory kept on the entry" : "by the lookup by id");
  }
});
