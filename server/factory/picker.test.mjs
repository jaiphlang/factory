// The one rule for a free agent slot: priority, then stage in turn, then age.

import assert from "node:assert/strict";
import { test } from "node:test";

import { ROTATION, pickNext } from "./picker.mjs";

const item = (stage, id, priority) => ({ stage, id, ...(priority ? { priority } : {}) });
const open = { slots: 1, builds: Infinity, lane: false };

// Starts one at a time in a single slot: each run finishes before the next
// pick. Returns the ids in the order they started.
function drain(waiting, pointer = 0, limits = open) {
  const order = [];
  let next;
  while ((next = pickNext(waiting, [], pointer, limits))) {
    order.push(next.item.id);
    waiting = waiting.filter((entry) => entry !== next.item);
    pointer = next.pointer;
  }
  return order;
}

test("with one slot and work in every stage at one priority, five starts cover the five stages in turn", () => {
  const waiting = [item("check", "M"), item("rebase", "X"), item("review", "R"), item("build", "B"), item("triage", "T")];
  assert.deepEqual(drain(waiting), ["T", "B", "R", "X", "M"]);
  assert.deepEqual(ROTATION, ["triage", "build", "review", "rebase", "check", "schedule"]);
});

test("rebases stop at their limit, like builds", () => {
  const waiting = [item("rebase", "X1"), item("rebase", "X2")];
  const running = [{ stage: "rebase" }, { stage: "rebase" }];
  assert.equal(pickNext(waiting, running, 0, { slots: 6, rebases: 2 }), null);
  assert.equal(pickNext(waiting, [{ stage: "rebase" }], 0, { slots: 6, rebases: 2 }).item.id, "X1");
});

test("the rotation goes round again, skipping stages with nothing runnable", () => {
  const waiting = [item("triage", "T1"), item("triage", "T2"), item("review", "R1"), item("review", "R2"), item("schedule", "S")];
  assert.deepEqual(drain(waiting), ["T1", "R1", "S", "T2", "R2"]);
});

test("a sync conflict starts before higher-priority work, and nothing else changes when none is waiting", () => {
  const limits = { slots: 1, builds: Infinity, lane: false };
  const sync = { stage: "review", priority: "low", issue: { id: "I-9", type: "sync" } };
  const high = { stage: "build", priority: "high", id: "B", issue: { id: "B", type: "change" } };
  assert.equal(pickNext([high, sync], [], 4, limits).item, sync);
  assert.equal(pickNext([high, sync], [], 4, limits).pointer, 4);
  assert.equal(pickNext([high, { stage: "triage", priority: "low", id: "T" }], [], 0, limits).item, high);
});

test("high priority in any stage starts before medium work; medium before low", () => {
  const waiting = [item("triage", "T"), item("build", "B", "low"), item("check", "M", "high"), item("review", "R", "medium")];
  assert.deepEqual(drain(waiting), ["M", "T", "R", "B"]);
});

test("within a stage the oldest goes first", () => {
  const waiting = [item("build", "B-old"), item("build", "B-new"), item("triage", "T")];
  assert.deepEqual(drain(waiting, 1), ["B-old", "T", "B-new"]);
});

test("the lane is never doubled", () => {
  const waiting = [item("check", "M1"), item("check", "M2"), item("review", "R")];
  const limits = { slots: 4, builds: Infinity, lane: false };
  assert.equal(pickNext(waiting, [{ stage: "check" }], 3, limits).item.id, "R", "a check is running");
  assert.equal(pickNext(waiting, [{ stage: "merge" }], 3, limits).item.id, "R", "a stored stage id merge still holds the lane");
  assert.equal(pickNext(waiting, [], 3, { ...limits, lane: true }).item.id, "R", "the lane is syncing or landing");
  assert.equal(pickNext([item("check", "M1")], [{ stage: "merge" }], 0, limits), null); // stored stage id
});

test("max_parallel_builds caps builds, and the slot goes to other work", () => {
  const limits = { slots: 4, builds: 2, lane: false };
  const running = [{ stage: "build" }, { stage: "build" }];
  assert.equal(pickNext([item("build", "B"), item("triage", "T", "low")], running, 1, limits).item.id, "T");
  assert.equal(pickNext([item("build", "B")], running, 1, limits), null);
  assert.equal(pickNext([item("build", "B")], running.slice(1), 1, limits).item.id, "B");
});

test("no slot is held back: builds alone may fill every slot, and a full worker starts nothing", () => {
  const limits = { slots: 3, builds: Infinity, lane: false };
  const waiting = [item("build", "B1"), item("build", "B2"), item("build", "B3"), item("build", "B4")];
  const running = [];
  let next;
  while ((next = pickNext(waiting.filter((entry) => !running.includes(entry)), running, 0, limits))) running.push(next.item);
  assert.deepEqual(running.map((entry) => entry.id), ["B1", "B2", "B3"]);
});

test("the pointer advances past the stage that started, and a reset pointer (a restart) still picks correctly", () => {
  const waiting = [item("triage", "T"), item("build", "B"), item("review", "R")];
  assert.deepEqual(pickNext(waiting, [], 1, open), { item: waiting[1], pointer: 2 });
  assert.deepEqual(pickNext(waiting, [], 4, open), { item: waiting[0], pointer: 1 }, "from schedules it wraps to triage");
  for (const reset of [0, undefined, null, Number.NaN, -1, 12]) {
    const next = pickNext(waiting, [], reset, open);
    assert.ok(next && waiting.includes(next.item), `pointer ${reset}`);
  }
  assert.equal(pickNext(waiting, [], undefined, open).item.id, "T", "after a restart it starts at triage");
  assert.deepEqual(drain(waiting, undefined), ["T", "B", "R"]);
});
