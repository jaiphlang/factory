// The watchdog: a run whose journal stops moving is flagged, the doctor's
// kill ends it so its stage starts again, an orphaned issue in flight goes
// back in line with a history note, and the third repeated failure goes to
// attention instead; a build whose agent keeps printing is left alone.
// Time is a fake clock the test moves. The hung build holds on a signal
// file the test releases, and the test waits on the factory's ticks, not
// on time; only the demo agent's next line in the trickle test waits for
// the real clock.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { RunsReader } from "../server/workspace/index.mjs";
import { ORPHAN_GRACE_MS, symptoms, watch } from "../server/factory/watchdog.mjs";
import { act, api, app, newIssue, useFactory, waitFor, waitForState } from "./harness.mjs";
import { updateInPlace } from "../server/core/recipe.mjs";

useFactory();

const MINUTE = 60_000;
const T0 = Date.parse("2026-11-24T10:00:00Z");
const iso = (ms) => new Date(ms).toISOString();

// A fake clock for the watchdog: `wall` and `mono` move together, in steps
// shorter than a pause, calling `tick(wall, mono)` after each.
async function clock(start, tick, mono = 0) {
  const now = { wall: start, mono };
  return {
    now,
    async advance(ms) {
      for (let left = ms; left > 0; left -= 30_000) {
        const step = Math.min(left, 30_000);
        now.wall += step;
        now.mono += step;
        await tick(now.wall, now.mono);
      }
    },
  };
}

test("a build whose journal stops moving is flagged once, with its journal's tail", async () => {
  // A journal the test writes: its last event is stamped T0, and the file's
  // own time is set to match rather than left to the machine's clock.
  const dir = mkdtempSync(join(tmpdir(), "watchdog-runs-"));
  const run = join(dir, "2026-11-24", "10-00-00-factory.jh");
  mkdirSync(run, { recursive: true });
  const file = join(run, "run_summary.jsonl");
  const events = [
    { type: "RUN_START", def: "build", source: "factory.jh", ts: iso(T0), run_id: "run-1" },
    { type: "STEP_START", ts: iso(T0), name: "build" },
  ];
  writeFileSync(file, events.map((event) => `${JSON.stringify(event)}\n`).join(""));
  utimesSync(file, T0 / 1000, T0 / 1000);

  const building = { id: "I-0001", state: "building", title: "x", thread: [], history: [] };
  const activity = [];
  const store = {
    update(ref, recipe, options) { const target = updateInPlace((id) => this.getIssue?.(id), ref, recipe, options); this.saveIssue?.(target); return target; },
    draft(ref) { return typeof ref === "string" ? this.getIssue?.(ref) : ref; },
    state: { active: [{ run_id: "run-1", def: "build", issue: "I-0001", stage: "build", started_at: iso(T0) }] },
    listIssues: () => [building],
    getIssue: () => building,
    logDispatch: (entry) => activity.push(entry),
    say: (issue, by, kind, text) => issue.thread.push({ by, kind, text }),
  };
  const factory = {
    store, runs: new RunsReader(dir), policy: { stall_minutes: 10 }, paused: false, lastError: "", flowsChanged: false, errorRun: null,
    workers: { current: () => [], byRun: () => null, restarting: false },
    log() {}, setup: () => [], idleReason: () => null, laneBusy: () => false, repo: { needsSync: () => false }, syncProblem: () => "",
  };
  const time = await clock(T0, (wall, mono) => watch(factory, wall, mono));

  await time.advance(9 * MINUTE);
  assert.deepEqual(symptoms(factory), [], "nine quiet minutes are under the limit");
  await time.advance(MINUTE);
  const [stalled] = symptoms(factory);
  assert.equal(stalled.type, "stalled");
  assert.equal(stalled.issue, "I-0001");
  assert.match(stalled.text, /^No new event from build run run-1 for 10 minutes\.$/);
  assert.ok(stalled.tail.length > 0);
  await time.advance(4 * MINUTE);
  assert.equal(symptoms(factory).length, 1, "still the one symptom");
  const said = building.thread.filter((message) => message.by === "watchdog");
  assert.equal(said.length, 1, "said once");
  assert.equal(said[0].text, stalled.text, "in one sentence");
  assert.equal(activity.filter((event) => event.by === "watchdog" && /No new event/.test(event.note)).length, 1);
  assert.equal(building.state, "building", "a flag is not a fix");
});

// Resolves with `probe`'s first truthy value, looked at after each tick of
// the factory (`looks`, called by the tick the DEMO_HANG test wraps). It has
// no deadline and no sleep of its own: a slow machine makes the test
// slower, never wrong; the test's own timeout only stops a hung suite.
const looks = new Set();
function afterTicks(probe) {
  return new Promise((resolve, reject) => {
    const look = () => {
      try {
        const value = probe();
        if (!value) return;
        looks.delete(look);
        resolve(value);
      } catch (error) {
        looks.delete(look);
        reject(error);
      }
    };
    looks.add(look);
  });
}

test("the doctor kills a hung build's process, the run ends and the build starts again", { timeout: 10 * MINUTE }, async () => {
  const { tick, watch: watchdog, consultDoctor } = Object.getPrototypeOf(app.factory);
  app.factory.tick = async function () {
    await tick.call(this);
    for (const look of [...looks]) look();
  };
  // The fake clock below runs past the build's time budget; this test is
  // about the doctor, so the budget is left out (test/budget.test.mjs).
  app.factory.overBudget = () => null;
  const { id } = await newIssue("DEMO_HANG Hangs until the doctor comes");
  // The demo agent writes <clone>.hang with its run id while it holds, and
  // goes on when the test writes <clone>.release.
  const clone = join(app.config.scratchDir, `build-${id}`);
  const holds = (runId) => existsSync(`${clone}.hang`) && readFileSync(`${clone}.hang`, "utf8") === runId;
  const issueOf = () => app.store.getIssue(id);
  // A wait for the build fails at once when the issue needs attention.
  const buildOf = (other) => {
    if (issueOf().state === "attention") assert.fail(`${id} needs attention: ${issueOf().error}`);
    return app.store.state.active.find((item) => item.issue === id && item.stage === "build" && item.run_id !== other);
  };
  try {
    const entry = await afterTicks(() => buildOf(null));
    await afterTicks(() => buildOf(null) && holds(entry.run_id));

    // Only the test's fake clock reaches the watchdog and the doctor from
    // here: as they would see it a minute past stall_minutes from now, with
    // no new event and nothing printed. Paused meanwhile, the factory moves
    // no issue between stages, so no other issue looks orphaned, and the
    // doctor is shown only this run, so no other run takes its slot.
    app.factory.watch = async () => {};
    app.factory.consultDoctor = async () => {};
    await app.factory.setPaused(true);
    const time = await clock(Date.now(), (wall, mono) => watchdog.call(app.factory, wall, mono), app.factory.clock.mono());
    await time.advance((app.factory.policy.stall_minutes + 1) * MINUTE);
    await app.factory.setPaused(false);
    app.factory.symptoms = () => symptoms(app.factory).filter((symptom) => symptom.run_id === entry.run_id);
    await consultDoctor.call(app.factory, time.now.wall);
    delete app.factory.symptoms;
    assert.ok(app.store.state.active.some((item) => item.def === "doctor" && item.doctor_for === entry.run_id), "the doctor is called");

    // Any outcome ends the wait: a doctor that cannot see the run's
    // processes cancels it, and the match below names the outcome.
    const issue = await afterTicks(() => issueOf().history.some((row) => row.by === "doctor") && issueOf());
    const note = issue.history.find((row) => row.by === "doctor");
    assert.match(note.note, /^Dr. Watson killed a hung process of build run \w+, so the build starts again \(fix 1 of 2\): the run's agent waits on a process that never returns\.$/);
    assert.equal(note.to, "ready");
    assert.ok(!app.store.state.active.some((item) => item.run_id === entry.run_id), "the hung run ended");
    const activity = (await api("/api/activity")).json.events;
    assert.ok(activity.some((event) => event.issue === id && event.text === note.note), "the same sentence is in Activity");

    // The build starts again and holds; released, it is built. Paused, the
    // factory settles it and starts nothing after it.
    const again = await afterTicks(() => buildOf(entry.run_id));
    await afterTicks(() => buildOf(null) && holds(again.run_id));
    await app.factory.setPaused(true);
    writeFileSync(`${clone}.release`, "");
    assert.equal((await afterTicks(() => issueOf().state !== "building" && issueOf())).state, "built");
    assert.equal((await act(id, "reject")).status, 200);
  } finally {
    delete app.factory.overBudget;
    // No hung demo build outlives the test, whatever it ended on.
    if (issueOf().state !== "rejected") {
      await act(id, "cancel");
      for (const item of app.store.state.active.filter((other) => other.issue === id)) {
        await app.factory.workers.byRun(item).cancel(item.run_id).catch(() => {});
      }
      writeFileSync(`${clone}.release`, "");
      await afterTicks(() => !app.store.state.active.some((item) => item.issue === id));
      await act(id, "reject");
    }
    looks.clear();
    delete app.factory.tick;
    delete app.factory.watch;
    delete app.factory.consultDoctor;
    delete app.factory.symptoms;
    await app.factory.setPaused(false);
    rmSync(`${clone}.hang`, { force: true });
    rmSync(`${clone}.release`, { force: true });
  }
});

test("a build whose agent prints for longer than stall_minutes is neither flagged nor handed to the doctor", async () => {
  // The fake clock runs past the build's time budget; the budget is not
  // what this test is about.
  app.factory.overBudget = () => null;
  const { id } = await newIssue("DEMO_TRICKLE Prints slowly while it works");
  // Only the test's fake clock reaches the watchdog and the doctor.
  app.factory.watch = async () => {};
  app.factory.consultDoctor = async () => {};
  const { watch: watchdog, consultDoctor } = Object.getPrototypeOf(app.factory);
  try {
    await waitForState(id, ["building"]);
    const entry = await waitFor("the build to be in flight", async () => app.store.state.active.find((item) => item.issue === id && item.stage === "build"));
    const key = await waitFor("its journal", async () => app.runs.keyForRunId(entry.run_id));
    await waitFor("its agent to be at work", async () => app.runs.journal(key, "")?.events?.some((event) => event.type === "PROMPT_START"));

    // Two fake minutes pass between looks; the agent prints a line or more
    // in each, and writes no journal event.
    const start = Date.now();
    let printed = app.runs.output(key).bytes;
    for (let minute = 2; minute <= app.factory.policy.stall_minutes + 10; minute += 2) {
      printed = await waitFor("the agent's next line", async () => app.runs.output(key).bytes > printed && app.runs.output(key).bytes);
      await watchdog.call(app.factory, start + minute * MINUTE);
      await consultDoctor.call(app.factory, start + minute * MINUTE);
      assert.deepEqual(app.factory.symptoms().filter((symptom) => symptom.run_id === entry.run_id), [], `not flagged after ${minute} minutes`);
    }
    assert.ok(!app.runs.journal(key, "").events.some((event) => event.type === "PROMPT_END"), "the agent was at work all along");
    assert.ok(!app.store.state.active.some((item) => item.def === "doctor"), "no doctor");
    assert.equal(app.store.getIssue(id).state, "building");
    assert.ok(app.store.state.active.some((item) => item.run_id === entry.run_id), "the build goes on");
  } finally {
    delete app.factory.watch;
    delete app.factory.consultDoctor;
    delete app.factory.overBudget;
    await act(id, "cancel");
    for (const item of app.store.state.active.filter((other) => other.issue === id)) {
      await app.factory.workers.byRun(item).cancel(item.run_id).catch(() => {});
    }
    await waitForState(id, ["attention"], 20_000).catch(() => {});
    await act(id, "reject");
  }
});

test("an orphaned issue is requeued with a history note; the third time it goes to attention", async () => {
  let restore = () => {};
  await app.factory.setPaused(true);
  try {
    const issue = await app.store.createIssue({ title: "Orphaned while building", body: "x", by: "factory" });
    // The factory's own ticks would call the watchdog with the real clock, at
    // moments the test does not choose: while this test runs only its fake
    // clock reaches it.
    const watchdog = Object.getPrototypeOf(app.factory).watch;
    app.factory.watch = async () => {};
    restore = () => { delete app.factory.watch; };
    const time = await clock(T0, (wall, mono) => watchdog.call(app.factory, wall, mono));
    const orphan = async () => {
      await app.store.transition(issue, "building", "factory", "starting build");
      await time.advance(ORPHAN_GRACE_MS);
      await time.advance(ORPHAN_GRACE_MS);
      await time.advance(10 * MINUTE);
    };

    await orphan();
    assert.equal(issue.state, "ready");
    const note = issue.history.at(-1);
    assert.equal(note.by, "watchdog");
    assert.equal(note.note, "The issue was building with no build run in flight, so the watchdog put it back in line (fix 1 of 2).");
    const activity = (await api("/api/activity")).json.events;
    assert.ok(activity.some((event) => event.issue === issue.id && event.text === note.note), "the same sentence is in Activity");

    await orphan();
    assert.equal(issue.state, "ready");
    assert.equal(issue.interventions, 2);

    await orphan();
    const parked = (await api(`/api/issues/${issue.id}`)).json;
    assert.equal(parked.state, "attention");
    assert.equal(parked.failed_from, "ready");
    assert.match(parked.error, /^The issue was building with no build run in flight after 2 fixes in a row, so the watchdog stopped/);
    await time.advance(10 * MINUTE);
    assert.equal(app.store.getIssue(issue.id).state, "attention", "no further action");

    // A retry starts the count again.
    assert.equal((await act(issue.id, "retry")).status, 200);
    assert.equal(app.store.getIssue(issue.id).interventions, 0);
    assert.equal((await act(issue.id, "reject")).status, 200);
  } finally {
    restore();
    await app.factory.setPaused(false);
  }
});
