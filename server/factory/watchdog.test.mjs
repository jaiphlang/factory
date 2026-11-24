// The watchdog reads each run's journal without counting jaiph's heartbeats,
// says each symptom once, and fixes what it can: a worker whose restart
// failed, a run whose worker is gone, an issue in flight with no run.

import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { RunsReader } from "../workspace/index.mjs";
import { needsAttention } from "./settle.mjs";
import { ORPHAN_GRACE_MS, journalActivity, symptoms, watch } from "./watchdog.mjs";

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
