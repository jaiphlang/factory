// The plan and review states must look different, and every tone must be styled.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { STATE } from "../web/lib/format.js";

test("the plan and review states are labelled by their action and have different tones", () => {
  assert.equal(STATE.plan_review[0], "Plan to approve");
  assert.equal(STATE.review[0], "Changes to review");
  assert.notEqual(STATE.plan_review[1], STATE.review[1]);
});

test("styles.css defines a chip rule for each tone in STATE", () => {
  const css = readFileSync(new URL("../web/styles.css", import.meta.url), "utf8");
  const tones = new Set(Object.values(STATE).map(([, tone]) => tone).filter(Boolean));
  for (const tone of tones) assert.match(css, new RegExp(`\\.chip\\.${tone}[,\\s{]`), `no chip rule for ${tone}`);
});
