// Every cancel names its caller and its reason: one log line, and
// `cancelled_by` as {caller, reason} on the entry.

import assert from "node:assert/strict";
import { test } from "node:test";

import { cancelCaller, cancelledBy, recordCancel } from "../core/cancel.mjs";
import { runRoutes } from "../http/runs.mjs";
import { cancelActiveRun, cancelIssue } from "./actions.mjs";
import { stopOverBudget } from "./budget.mjs";
import { cancelRun, markCancelled } from "./cancel.mjs";
import * as doctor from "./doctor.mjs";
import { updateInPlace } from "../core/recipe.mjs";

function fake(active) {
  const lines = [];
  const cancelled = [];
  const issue = { id: "I-0001", title: "t", state: "building", runs: [{ run_id: "run-1", status: "running" }], thread: [], history: [] };
  const factory = {
    lines,
    cancelled,
    issue,
    log: (line) => lines.push(line),
    markCancelled(entry, who) { return markCancelled(this, entry, who); },
    store: {
      state: { active },
      saveState() {},
      saveIssue() {},
      update(ref, recipe, options) { const target = updateInPlace((id) => this.getIssue?.(id), ref, recipe, options); this.saveIssue?.(target); return target; },
      draft(ref) { return typeof ref === "string" ? this.getIssue?.(ref) : ref; },
      getIssue: () => issue,
      listIssues: () => [issue],
      logDispatch() {},
      removeActive(runId) { this.state.active = this.state.active.filter((entry) => entry.run_id !== runId); },
    },
    workers: { byRun: () => ({ cancel: async (runId) => cancelled.push(runId) }) },
  };
  return factory;
}

const entry = () => ({ run_id: "run-12345678", def: "build", issue: "I-0001", stage: "build" });

function assertOneLine(factory, caller, reason) {
  const named = factory.lines.filter((line) => line.startsWith("cancel:"));
  assert.equal(named.length, 1);
  assert.ok(named[0].includes(caller) && named[0].includes(reason), named[0]);
  assert.deepEqual(factory.store.state.active[0]?.cancelled_by ?? factory.recorded, { caller, reason });
}

test("the helper refuses a missing caller or reason", async () => {
  assert.throws(() => recordCancel({}, { reason: "x" }), /needs a caller/);
  assert.throws(() => recordCancel({}, { caller: "factory" }), /needs a reason/);
  assert.throws(() => recordCancel({}), /needs a caller/);
  const factory = fake([entry()]);
  await assert.rejects(async () => markCancelled(factory, factory.store.state.active[0], {}), /needs a caller/);
  assert.equal(factory.lines.length, 0);
});

test("an old string entry is read as the caller alone", () => {
  assert.deepEqual(cancelledBy({ cancelled_by: "human" }), { caller: "human", reason: "" });
  assert.equal(cancelCaller({ cancelled_by: "budget" }), "budget");
  assert.equal(cancelledBy({}), null);
  assert.equal(cancelCaller({}), "");
});

test("cancelRun records, logs once and asks the worker", async () => {
  const factory = fake([entry()]);
  await cancelRun(factory, factory.store.state.active[0], { caller: "factory", reason: "testing" });
  assertOneLine(factory, "factory", "testing");
  assert.deepEqual(factory.cancelled, ["run-12345678"]);
});

test("cancelActiveRun (a note, a reject, a dependent) names its caller", async () => {
  const factory = fake([entry()]);
  const recorded = factory.store.state.active[0];
  await cancelActiveRun(factory, factory.issue, { caller: "human", reason: "alice added a note to I-0001" });
  assert.deepEqual(recorded.cancelled_by, { caller: "human", reason: "alice added a note to I-0001" });
  assert.equal(factory.lines.filter((line) => line.startsWith("cancel:")).length, 1);
  assert.match(factory.lines[0], /human cancelled build run run-1234 of I-0001: alice added a note/);
  const bare = fake([entry()]);
  await assert.rejects(() => cancelActiveRun(bare, bare.issue), /needs a caller/);
  assert.deepEqual(bare.cancelled, [], "nothing is cancelled without a caller");
});

test("cancelIssue records the person", async () => {
  const factory = fake([entry()]);
  await cancelIssue(factory, "I-0001");
  assertOneLine(factory, "human", "I-0001 cancelled from the issue page");
});

test("the budget names itself", async () => {
  const factory = fake([entry()]);
  factory.issue.state = "ready"; // not building: only the cancel is under test
  await stopOverBudget(factory, [{ entry: factory.store.state.active[0], minutes: 90 }]);
  assertOneLine(factory, "budget", "over its 90-minute budget");
});

test("the doctor and the watchdog name themselves", async () => {
  for (const [by, reason] of [["doctor", "Dr. Watson's finding"], ["watchdog", "the run is past a limit the watchdog sets or its fixes are used up"]]) {
    const factory = fake([entry()]);
    await doctor.stopRun(factory, factory.store.state.active[0], by);
    assertOneLine(factory, by, reason);
  }
});

// Session, API token and FACTORY_TOKEN all reach this route: it records a person.
test("POST /api/runs/<id>/cancel records caller human", async () => {
  const factory = fake([entry()]);
  const active = factory.store.state.active[0];
  const ctx = {
    config: {},
    store: factory.store,
    factory,
    workers: factory.workers,
    runs: { ready: async () => {}, summarize: () => ({ run_id: "run-12345678" }) },
    repo: {},
  };
  let sent;
  const call = { method: "POST", head: "runs", id: "run-12345678", sub: "cancel", rest: [], url: new URL("http://x/"), send: (status, body) => { sent = { status, body }; } };
  await runRoutes(ctx, call);
  assert.equal(sent.status, 202);
  assert.equal(active.cancelled_by.caller, "human");
  assert.match(active.cancelled_by.reason, /API/);
  assert.equal(factory.lines.filter((line) => line.startsWith("cancel: human")).length, 1);
});
