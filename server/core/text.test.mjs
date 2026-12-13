// reviewTestsLabel: not_run becomes the board's human label plus the
// selector reason; passed and failed stay raw for the reviewer.

import assert from "node:assert/strict";
import { test } from "node:test";

import { NOT_RUN_LABEL, reviewTestsLabel } from "./text.mjs";

test("not_run is the Integrate label with the selector reason", () => {
  assert.equal(reviewTestsLabel("not_run", "the full check runs in Integrate (package.json changed)"),
    `${NOT_RUN_LABEL}: the full check runs in Integrate (package.json changed)`);
  assert.equal(reviewTestsLabel("not_run", ""), NOT_RUN_LABEL);
  assert.equal(reviewTestsLabel("not_run"), NOT_RUN_LABEL);
});

test("passed and failed stay as the reviewer already saw them", () => {
  assert.equal(reviewTestsLabel("passed"), "passed");
  assert.equal(reviewTestsLabel("failed"), "failed");
  assert.equal(reviewTestsLabel(""), "not run");
  assert.equal(reviewTestsLabel(undefined), "not run");
});
