// The capacity reading stays fresh while agents work: a reading older than five
// minutes is refreshed in the background, without holding work.

import assert from "node:assert/strict";
import { test } from "node:test";

import { refreshUsage, usage, usageAllows } from "../server/factory/usage.mjs";
import { updateInPlace } from "../server/core/recipe.mjs";

const MINUTE = 60 * 1000;

function fakeFactory({ readAgo, ok = true, probing = false, enabled = true }) {
  const now = Date.parse("2026-11-17T12:00:00Z");
  const dispatched = [];
  const factory = {
    now,
    dispatched,
    policy: { usage_gate: enabled },
    workers: { agentCredentials: () => [] },
    store: {
      update(ref, recipe, options) { const target = updateInPlace((id) => this.getIssue?.(id), ref, recipe, options); this.saveIssue?.(target); return target; },
      draft(ref) { return typeof ref === "string" ? this.getIssue?.(ref) : ref; },
      state: {
        usage: readAgo === null ? null : { at: new Date(now - readAgo).toISOString(), ok, why: "", tiers: { deep: "claude:opus" }, readings: { claude: { session: 10, week: 20 } } },
        active: probing ? [{ def: "capacity" }] : [],
      },
    },
    log: () => {},
    needsDef: () => true,
    dispatch: async (def) => {
      dispatched.push(def);
    },
  };
  factory.usage = (at) => usage(factory, at);
  factory.refreshUsage = (at) => refreshUsage(factory, at);
  return factory;
}

test("a reading older than five minutes is refreshed without holding work", async () => {
  const factory = fakeFactory({ readAgo: 6 * MINUTE });
  assert.equal(await usageAllows(factory, factory.now), true);
  assert.deepEqual(factory.dispatched, ["capacity"]);
});

test("a recent reading is not read again", async () => {
  const factory = fakeFactory({ readAgo: 2 * MINUTE });
  assert.equal(await usageAllows(factory, factory.now), true);
  await refreshUsage(factory, factory.now);
  assert.deepEqual(factory.dispatched, []);
});

test("no second probe while one is running, and none when the gate is off", async () => {
  const running = fakeFactory({ readAgo: 6 * MINUTE, probing: true });
  await refreshUsage(running, running.now);
  assert.deepEqual(running.dispatched, []);
  const off = fakeFactory({ readAgo: 60 * MINUTE, enabled: false });
  await refreshUsage(off, off.now);
  assert.deepEqual(off.dispatched, []);
});

test("a busy worker does not stop other work from starting", async () => {
  class WorkerBusy extends Error {}
  const factory = fakeFactory({ readAgo: 6 * MINUTE });
  factory.dispatch = async () => {
    throw new WorkerBusy("busy");
  };
  assert.equal(await usageAllows(factory, factory.now), true);
});

test("without the capacity def nothing is probed and agent work waits", async () => {
  const factory = fakeFactory({ readAgo: null });
  factory.needsDef = (def) => def !== "capacity";
  assert.equal(await usageAllows(factory, factory.now), false);
  await refreshUsage(factory, factory.now);
  assert.deepEqual(factory.dispatched, []);
});

test("a workflow set that exports capacity_quota is probed with the out-of-quota marks", async () => {
  const factory = fakeFactory({ readAgo: 6 * MINUTE });
  factory.defParams = { capacity: ["credentials"], capacity_quota: ["credentials", "out_of_quota"] };
  factory.store.state.out_of_quota = { claude: "2026-11-17T11:00:00Z" };
  factory.runs = { keyForRunId: () => null };
  factory.config = { runsDir: "/nonexistent" };
  const calls = [];
  factory.dispatch = async (def, args) => calls.push([def, args]);
  await refreshUsage(factory, factory.now);
  assert.deepEqual(calls, [["capacity_quota", { credentials: "", out_of_quota: JSON.stringify({ claude: "2026-11-17T11:00:00Z" }) }]]);
});

test("a workflow set with only capacity is probed with capacity", async () => {
  const factory = fakeFactory({ readAgo: 6 * MINUTE });
  factory.defParams = { capacity: ["credentials"] };
  const calls = [];
  factory.dispatch = async (def, args) => calls.push([def, args]);
  await refreshUsage(factory, factory.now);
  assert.deepEqual(calls, [["capacity", { credentials: "" }]]);
});

test("a running capacity_quota probe counts as probing", () => {
  const factory = fakeFactory({ readAgo: 1 * MINUTE, probing: true });
  factory.store.state.active = [{ def: "capacity_quota" }];
  assert.equal(factory.usage(factory.now).probing, true);
});
