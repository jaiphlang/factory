// A queued ship only waits for runs that write to the clone. A review &
// merge holds the lane for minutes but only reads the clone, so a plain
// ship goes ahead; one that must first take your commits still waits.

import assert from "node:assert/strict";
import { test } from "node:test";

import { driveShip } from "../server/factory/ship.mjs";

function fakeFactory({ active, needsSync }) {
  const factory = {
    dispatched: [],
    baseBranch: "main",
    config: { workspace: "/work" },
    store: { state: { pull: { pending: true }, active }, saveState() {} },
    repo: { needsSync: () => needsSync },
    syncProblem: () => "",
    needsDef: () => true,
    laneBusy: () => active.some((entry) => entry.lane),
    dispatch: async (def) => { factory.dispatched.push(def); },
  };
  return factory;
}

test("a plain ship runs while a review holds the lane", async () => {
  const factory = fakeFactory({ active: [{ def: "review_merge", lane: true }], needsSync: false });
  await driveShip(factory);
  assert.deepEqual(factory.dispatched, ["pull_into"]);
});

test("a ship waits while something writes the clone or another ship runs", async () => {
  const factory = fakeFactory({ active: [{ def: "land", lane: true }], needsSync: false });
  await driveShip(factory);
  assert.deepEqual(factory.dispatched, []);
  const again = fakeFactory({ active: [{ def: "ship", lane: true }], needsSync: false });
  await driveShip(again);
  assert.deepEqual(again.dispatched, []);
});

test("a ship that needs your commits first waits for the review", async () => {
  const factory = fakeFactory({ active: [{ def: "review_merge", lane: true }], needsSync: true });
  await driveShip(factory);
  assert.deepEqual(factory.dispatched, []);
});
