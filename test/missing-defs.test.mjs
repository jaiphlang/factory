// A workflow set that lacks an optional def is skipped with one plain note:
// no tick error, and the note is not repeated on later ticks. Shipping runs
// the ship def; a workflow set without one ships nothing until it has it.

import assert from "node:assert/strict";
import { test } from "node:test";

import { driveShip } from "../server/factory/ship.mjs";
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
    store: { state: { pull: { pending: true }, active: [], usage: null }, saveState() {} },
    repo: { needsSync: () => needsSync, head: () => "c".repeat(40), aheadCommits: () => [] },
    workers: { agentCredentials: () => [], up: () => true, roleOf: () => "agent" },
    syncProblem: () => "",
    startSync: async () => { factory.dispatched.push("sync"); },
    laneBusy: () => false,
    log: (line) => factory.logs.push(line),
    missingDefNote: (def) => missingDefNote(factory, def),
    needsDef: (def) => check(factory, def),
    dispatch: async (def, args) => {
      factory.dispatched.push(def);
      factory.args = args;
    },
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

test("a missing sync def before a ship is skipped once", async () => {
  const factory = fakeFactory({ needsSync: true });
  for (let tick = 0; tick < 3; tick++) await driveShip(factory);
  assert.deepEqual(factory.dispatched, []);
  assert.equal(factory.logs.filter((line) => line.includes("no sync def")).length, 1);
});

test("without a ship def the ship stays queued with one note: there is no fallback", async () => {
  const factory = fakeFactory();
  factory.defParams = { capacity: [], sync: [], pull_into: [] };
  for (let tick = 0; tick < 3; tick++) await driveShip(factory);
  assert.deepEqual(factory.dispatched, []);
  assert.equal(factory.store.state.pull.pending, true);
  assert.equal(factory.logs.filter((line) => line.includes("no ship def")).length, 1);
});

test("a workflow set that serves the ship def ships through it, with the clone's head", async () => {
  const factory = fakeFactory();
  factory.defParams = { capacity: [], sync: [], ship: [] };
  await driveShip(factory);
  assert.deepEqual(factory.dispatched, ["ship"]);
  assert.deepEqual(factory.args, { commit: "c".repeat(40), target: "/work", branch: "main" });
  assert.equal(factory.logs.length, 0);
});
