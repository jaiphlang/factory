// A workflow set that lacks an optional def is skipped with one plain note:
// no tick error, and the note is not repeated on later ticks.

import assert from "node:assert/strict";
import { test } from "node:test";

import { drivePull } from "../server/factory/clone.mjs";
import { needsDef as check, missingDefNote } from "../server/factory/stages.mjs";
import { refreshUsage, usage, usageAllows } from "../server/factory/usage.mjs";

function fakeFactory({ needsSync = false } = {}) {
  const factory = {
    logs: [],
    dispatched: [],
    defParams: { build: [] },
    baseBranch: "main",
    config: { workspace: "/work" },
    policy: { usage_gate: true },
    workers: { agentCredentials: () => [] },
    store: { state: { pull: { pending: true }, active: [], usage: null }, saveState() {} },
    repo: { needsSync: () => needsSync },
    syncProblem: () => "",
    conflictIssue: () => null,
    laneBusy: () => false,
    log: (line) => factory.logs.push(line),
    missingDefNote: (def) => missingDefNote(factory, def),
    needsDef: (def) => check(factory, def),
    dispatch: async (def) => { factory.dispatched.push(def); },
  };
  factory.usage = (at) => usage(factory, at);
  factory.refreshUsage = (at) => refreshUsage(factory, at);
  return factory;
}

test("a missing capacity def holds work with one note and no error", async () => {
  const factory = fakeFactory();
  for (let tick = 0; tick < 3; tick++) assert.equal(await usageAllows(factory, Date.now()), false);
  assert.deepEqual(factory.dispatched, []);
  assert.equal(factory.logs.filter((line) => line.includes("no capacity def")).length, 1);
});

test("a missing sync def before a pull is skipped once", async () => {
  const factory = fakeFactory({ needsSync: true });
  for (let tick = 0; tick < 3; tick++) await drivePull(factory);
  assert.deepEqual(factory.dispatched, []);
  assert.equal(factory.logs.filter((line) => line.includes("no sync def")).length, 1);
});

test("a missing pull def keeps the pull queued with one note", async () => {
  const factory = fakeFactory();
  for (let tick = 0; tick < 3; tick++) await drivePull(factory);
  assert.deepEqual(factory.dispatched, []);
  assert.equal(factory.store.state.pull.pending, true);
  assert.equal(factory.logs.filter((line) => line.includes("no pull_into def")).length, 1);
});

test("a workflow set that serves every def behaves as before", async () => {
  const factory = fakeFactory();
  factory.defParams = { capacity: [], sync: [], pull_into: [] };
  await drivePull(factory);
  assert.deepEqual(factory.dispatched, ["pull_into"]);
  assert.equal(factory.logs.length, 0);
});
