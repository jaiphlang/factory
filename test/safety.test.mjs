// Safety is triage's 1-10 rating: 1 needs a human, 10 is safe to land
// unread. It replaced risk on the reverse scale (safety = 11 - risk).

import assert from "node:assert/strict";
import { test } from "node:test";

import { isSuggestedSafety, normalizeSafety, readSafety, safetyFromRisk } from "../server/core/safety.mjs";

test("a stored safety is a whole number 1-10; anything else is 1, so it never skips a gate", () => {
  assert.deepEqual([1, "7", "10"].map(normalizeSafety), [1, 7, 10]);
  assert.deepEqual(["safe", "", null, undefined, 0, 11, "4.5"].map(normalizeSafety), Array(7).fill(1));
});

test("an older risk is read as 11 minus it, its labels too; an unreadable one is safety 1", () => {
  assert.deepEqual([1, "7", 10].map(safetyFromRisk), [10, 4, 1]);
  assert.deepEqual(["low", "medium", "high", "Low"].map(safetyFromRisk), [9, 6, 1, 9]);
  assert.deepEqual(["trivial", "", null, 0, 11].map(safetyFromRisk), Array(5).fill(1));
});

test("a workflow answer gives safety, or the risk of a workflow from before safety", () => {
  assert.equal(readSafety({ safety: 8 }), 8);
  assert.equal(readSafety({ risk: 3 }), 8);
  assert.equal(readSafety({ safety: 2, risk: 3 }), 2, "safety wins");
  assert.equal(readSafety({}), 1);
  assert.equal(readSafety(null), 1);
});

test("a suggested safety is a whole number 1-10, never a label or a string", () => {
  assert.equal(isSuggestedSafety(1) && isSuggestedSafety(10), true);
  for (const bad of [0, 11, 4.5, "7", "high", null, undefined, "", true]) assert.equal(isSuggestedSafety(bad), false);
});
