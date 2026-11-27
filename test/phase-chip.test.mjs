import assert from "node:assert/strict";
import { test } from "node:test";

const { phaseOf } = await import("../web/lib/format.js");

test("a running def maps to its pipeline phase", () => {
  assert.equal(phaseOf("triage"), "triage");
  assert.equal(phaseOf("build"), "build");
  assert.equal(phaseOf("review"), "review");
  assert.equal(phaseOf("integrate"), "integrate");
  assert.equal(phaseOf("review_patch"), "review"); // stored def name
  assert.equal(phaseOf("check_patch"), "integrate"); // stored def name
  assert.equal(phaseOf("review_merge"), "integrate"); // stored def name
  assert.equal(phaseOf("land_merge"), "sync");
});

test("unknown or missing defs fall back", () => {
  assert.equal(phaseOf("sync"), "sync");
  assert.equal(phaseOf(undefined), "running");
});
