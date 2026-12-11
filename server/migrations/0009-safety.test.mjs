import assert from "node:assert/strict";
import { test } from "node:test";

import { id, rewriteSafetyKeys, touches } from "./0009-safety.mjs";

test("risk_threshold T becomes min_safety 11 - T, in place, and the other keys stay", () => {
  const raw = { check: "npm test", policy: { risk_threshold: 3, auto_land: "low", sensitive_paths: ["deploy/"] }, project: "kept" };
  const { next, summary, changed } = rewriteSafetyKeys(raw);
  assert.equal(changed, true);
  assert.deepEqual(next.policy, { min_safety: 8, auto_land: "low", sensitive_paths: ["deploy/"] });
  assert.equal(next.project, "kept");
  assert.equal(summary, "policy.risk_threshold is now policy.min_safety");
  assert.equal(raw.policy.risk_threshold, 3, "the input is left as it was");
  assert.equal(rewriteSafetyKeys({ policy: { risk_threshold: 0 } }).next.policy.min_safety, 11, "0 reviewed everything");
  assert.equal(rewriteSafetyKeys({ policy: { risk_threshold: 10 } }).next.policy.min_safety, 1, "10 reviewed nothing");
});

test("min_safety wins when both are set; nothing to rename changes nothing; a bad value is refused", () => {
  const both = rewriteSafetyKeys({ policy: { risk_threshold: 3, min_safety: 5 } });
  assert.deepEqual(both.next.policy, { min_safety: 5 });
  assert.match(both.summary, /removed policy.risk_threshold because policy.min_safety is already set/);
  const none = { policy: { min_safety: 8 } };
  assert.deepEqual(rewriteSafetyKeys(none), { next: none, summary: "", changed: false });
  assert.throws(() => rewriteSafetyKeys({ policy: { risk_threshold: "high" } }), /policy.risk_threshold must be a whole number from 0 to 10 to become policy.min_safety/);
  assert.equal(id, "0009-safety");
  assert.deepEqual(touches, ["factory.json", "ledger"]);
});
