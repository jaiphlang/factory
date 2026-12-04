// One waiting reason per issue, and the Floor's slot vs blocked counts.

import assert from "node:assert/strict";
import { test } from "node:test";

import { allWaits, noteWaitReasons, waitCounts, waitReason } from "./waiting.mjs";
import { updateInPlace } from "../core/recipe.mjs";

function fake({ issues = [], active = [], paused = false, budget = false, usage = "open", why = "", lane = false, slots = 3 } = {}) {
  return {
    paused,
    config: { maxConcurrent: slots },
    store: {
      state: { active },
      listIssues: () => issues,
      getIssue: (id) => issues.find((issue) => issue.id === id),
      saveIssue() {},
      update(ref, recipe, options) { const target = updateInPlace((id) => this.getIssue?.(id), ref, recipe, options); this.saveIssue?.(target); return target; },
      draft(ref) { return typeof ref === "string" ? this.getIssue?.(ref) : ref; },
    },
    budget: () => ({ exhausted: budget }),
    usage: () => ({ state: usage, last: why ? { why } : null }),
    laneBusy: () => lane || active.some((entry) => entry.lane),
  };
}

const issue = (id, state, extra = {}) => ({ id, state, ...extra });
const agent = (id, extra = {}) => ({ role: "agent", issue: id, ...extra });

test("a blocked issue shows waiting for the other id and is not counted as waiting for a slot", () => {
  const issues = [
    issue("I-0187", "ready"),
    issue("I-1", "ready", { after: "I-0187" }),
    issue("I-2", "queued"),
  ];
  const factory = fake({ issues, active: [agent("I-0210"), agent("I-0152"), agent("I-0182")], slots: 3 });
  assert.deepEqual(waitReason(factory, issues[1]), { kind: "blocked", text: "waiting for I-0187 (ready)" });
  assert.equal(waitReason(factory, issues[2]).kind, "slot");
  assert.deepEqual(waitCounts(factory, issues), { blocked: 1, slot: 2, lane: 0, capacity: 0 });
});

test("slot, lane and capacity reasons name the occupying issues", () => {
  const slots = fake({
    issues: [issue("I-9", "queued")],
    active: [agent("I-0210"), agent("I-0152"), agent("I-0182")],
    slots: 3,
  });
  assert.deepEqual(waitReason(slots, slots.store.listIssues()[0]), {
    kind: "slot",
    text: "waiting for an agent slot: 3 of 3 in use by I-0210, I-0152, I-0182",
  });

  const lane = fake({
    issues: [issue("I-9", "approved")],
    active: [{ role: "agent", issue: "I-0182", stage: "check", lane: true }],
    lane: true,
    slots: 4,
  });
  assert.deepEqual(waitReason(lane, lane.store.listIssues()[0]), {
    kind: "lane",
    text: "waiting for the lane: I-0182 is integrating",
  });
  const named = fake({
    issues: [issue("I-9", "approved")],
    active: [{ role: "agent", issue: "I-0182", def: "integrate", lane: true }],
    lane: true,
    slots: 4,
  });
  assert.equal(waitReason(named, named.store.listIssues()[0]).text, "waiting for the lane: I-0182 is integrating");

  const at = new Date(2026, 0, 5, 8, 12).toISOString();
  const text = (entry) => {
    const other = fake({ issues: [issue("I-9", "approved")], active: [{ role: "agent", lane: true, started_at: at, ...entry }], lane: true, slots: 4 });
    return waitReason(other, other.store.listIssues()[0]);
  };
  assert.deepEqual(text({ def: "sync" }), { kind: "lane", text: "waiting for the lane: the factory is taking your new commits (sync), since 08:12" });
  assert.deepEqual(text({ def: "undo", issue: "I-0042" }), { kind: "lane", text: "waiting for the lane: undoing I-0042, since 08:12" });
  assert.deepEqual(text({ def: "save_files" }), { kind: "lane", text: "waiting for the lane: saving files from the UI, since 08:12" });

  const held = fake({ issues: [issue("I-9", "queued")], usage: "holding", why: "Claude is at 93% (limit 90%)" });
  assert.deepEqual(waitReason(held, held.store.listIssues()[0]), { kind: "capacity", text: "waiting for capacity: Claude at 93%" });
  assert.equal(waitReason(fake({ issues: [issue("I-9", "ready")], paused: true }), issue("I-9", "ready")).text, "waiting for capacity: paused");
  assert.equal(waitReason(fake({ issues: [issue("I-9", "built")], budget: true }), issue("I-9", "built")).text, "waiting for capacity: budget");
});

test("a blocked issue stays blocked when slots are full, paused, or the lane is busy", () => {
  const issues = [issue("I-1", "ready"), issue("I-2", "ready", { after: "I-1" })];
  const factory = fake({ issues, active: [agent("I-9"), { role: "agent", issue: "I-1", stage: "merge", lane: true }], paused: true, slots: 1 }); // stored stage id
  assert.equal(waitReason(factory, issues[1]).kind, "blocked");
});

test("an approved submitted patch waits for its after, not for a slot", () => {
  const issues = [issue("I-1", "ready"), issue("I-2", "approved", { type: "patch", after: "I-1" })];
  const factory = fake({ issues, active: [agent("I-9")], slots: 1 });
  assert.deepEqual(waitReason(factory, issues[1]), { kind: "blocked", text: "waiting for I-1 (ready)" });
  assert.equal(waitCounts(factory, issues).slot, 1);
  assert.equal(waitCounts(factory, issues).blocked, 1);
});

test("a missing-def note is kept, not replaced by a slot wait", async () => {
  const issue = { id: "I-9", state: "queued", waiting: "waiting for the workflows to have the triage def, which this version of the factory calls" };
  const factory = fake({ issues: [issue], active: [agent("I-1")], slots: 1 });
  assert.equal(waitReason(factory, issue).text, issue.waiting);
  await noteWaitReasons(factory, [issue]);
  assert.match(issue.waiting, /triage def/);
});

test("the note is rewritten in place and adds no history", async () => {
  const queued = issue("I-9", "queued");
  const factory = fake({ issues: [queued], active: [agent("I-1")], slots: 1 });
  let saves = 0;
  factory.store.saveIssue = () => (saves += 1);
  await noteWaitReasons(factory, [queued]);
  await noteWaitReasons(factory, [queued]);
  assert.equal(queued.waiting, "waiting for an agent slot: 1 of 1 in use by I-1");
  assert.equal(queued.wait_kind, "slot");
  assert.equal(saves, 1);
  assert.equal(queued.history, undefined);
});

test("a patch Integrate is working on is not waiting; the other approved ones wait for the lane", () => {
  const issues = [issue("I-1", "merging"), issue("I-2", "merging"), issue("I-3", "approved")];
  const factory = fake({ issues, active: [{ role: "agent", stage: "check", lane: true, batch: ["I-1", "I-2"] }] });
  assert.equal(waitReason(factory, issues[0]), null);
  assert.deepEqual(waitReason(factory, issues[2]), { kind: "lane", text: "waiting for the lane: a batch of 2 is being integrated" });
  assert.deepEqual(waitCounts(factory, issues), { blocked: 0, slot: 0, lane: 1, capacity: 0 });
});

test("allWaits runs the scheduler once and matches waitReason and waitCounts", () => {
  const issues = [
    issue("I-0187", "ready"),
    issue("I-1", "ready", { after: "I-0187" }),
    issue("I-2", "queued"),
  ];
  const factory = fake({ issues, active: [agent("I-0210"), agent("I-0152"), agent("I-0182")], slots: 3 });
  let runs = 0;
  const listIssues = factory.store.listIssues;
  factory.store.listIssues = () => { runs += 1; return listIssues(); };
  const waits = allWaits(factory);
  assert.equal(runs, 1);
  for (const one of issues) assert.deepEqual(waits[one.id] ?? null, waitReason(factory, one));
  assert.deepEqual(waitCounts(factory, issues, waits), waitCounts(factory, issues));
});
