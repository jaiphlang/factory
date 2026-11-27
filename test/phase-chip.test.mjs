import assert from "node:assert/strict";
import { test } from "node:test";

const { phaseOf } = await import("../web/lib/format.js");

test("a running def maps to its pipeline phase", () => {
  assert.equal(phaseOf("triage"), "triage");
  assert.equal(phaseOf("build"), "build");
  assert.equal(phaseOf("review"), "review");
  assert.equal(phaseOf("integrate"), "check");
  assert.equal(phaseOf("review_patch"), "review"); // stored def name
  assert.equal(phaseOf("check_patch"), "check"); // stored def name
  assert.equal(phaseOf("review_merge"), "check"); // stored def name
  assert.equal(phaseOf("land_merge"), "land");
});

test("unknown or missing defs fall back", () => {
  assert.equal(phaseOf("sync"), "sync");
  assert.equal(phaseOf(undefined), "running");
});
