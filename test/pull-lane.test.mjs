// A queued pull only waits for runs that write to the clone. A review &
// merge holds the lane for minutes but only reads the clone, so a plain
// pull goes ahead; a pull that must first take your commits still waits.

import assert from "node:assert/strict";
import { test } from "node:test";

import { drivePull } from "../server/factory/clone.mjs";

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

test("a plain pull runs while a review holds the lane", async () => {
  const factory = fakeFactory({ active: [{ def: "review_merge", lane: true }], needsSync: false });
  await drivePull(factory);
  assert.deepEqual(factory.dispatched, ["pull_into"]);
});

test("a pull waits while something writes the clone", async () => {
  const factory = fakeFactory({ active: [{ def: "land", lane: true }], needsSync: false });
  await drivePull(factory);
  assert.deepEqual(factory.dispatched, []);
});

test("a pull that needs your commits first waits for the review", async () => {
  const factory = fakeFactory({ active: [{ def: "review_merge", lane: true }], needsSync: true });
  await drivePull(factory);
  assert.deepEqual(factory.dispatched, []);
});
