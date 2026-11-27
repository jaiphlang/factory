// Risk is an integer 1-10; the threshold in policy decides what a human sees.

import assert from "node:assert/strict";
import { test } from "node:test";

import { isSuggestedRisk, normalizeRisk } from "../server/core/risk.mjs";
import { mergeDecision } from "../server/factory/gates.mjs";
import { createFlowEdit, planGate, triageTasks } from "../server/factory/intake.mjs";
import { migratePolicy, validatePolicy } from "../server/workspace/index.mjs";

const factory = (risk_threshold) => ({ policy: { risk_threshold, auto_land: "low", auto_land_max_lines: 200, sensitive_paths: [] } });

test("risk labels from older files map to numbers and anything unknown is 10", () => {
  assert.deepEqual(["low", "medium", "high", "Low"].map(normalizeRisk), [2, 5, 10, 2]);
  assert.deepEqual([1, "7", "10"].map(normalizeRisk), [1, 7, 10]);
  assert.deepEqual(["trivial", "", null, undefined, 0, 11, "4.5"].map(normalizeRisk), Array(7).fill(10));
  assert.equal(triageTasks(null, { status: "planned", tasks: [{ plan: "p", risk: 4 }] })[0].risk, 4);
  assert.equal(triageTasks(null, { status: "planned", tasks: [{ plan: "p", risk: 0 }] })[0].risk, 10, "a task risk out of range is 10");
});

test("a risk at the threshold skips plan review; above it goes to review", () => {
  assert.equal(planGate(factory(3), 3), "ready");
  assert.equal(planGate(factory(3), 4), "plan_review");
  assert.equal(planGate(factory(0), 1), "plan_review");
  assert.equal(planGate(factory(10), 10), "ready");
});

test("a suggested risk is a whole number 1-10, never a string or a label", () => {
  assert.equal(isSuggestedRisk(1) && isSuggestedRisk(10), true);
  for (const bad of [0, 11, 4.5, "7", "high", null, undefined, "", true]) assert.equal(isSuggestedRisk(bad), false);
});

test("a patch merges without a human only up to the threshold", () => {
  const issue = (risk) => ({ risk, type: "change", review: { status: "approve" }, patch: { check: "passed" } });
  const facts = { lines: 5, paths: ["a.js"] };
  assert.equal(mergeDecision(factory(3), issue(3), facts).auto, true);
  const over = mergeDecision(factory(3), issue(4), facts);
  assert.equal(over.auto, false);
  assert.match(over.reasons[0], /risk 4 is above your threshold of 3/);
  assert.equal(mergeDecision(factory(10), issue(10), facts).auto, true);
  assert.equal(mergeDecision(factory(10), { ...issue(10), type: "flows" }, facts).auto, false, "a workflow edit always needs a human");
});

test("plan_approval in an old config becomes a threshold, and the threshold is validated", () => {
  assert.equal(migratePolicy({ plan_approval: "always" }).risk_threshold, 0);
  assert.equal(migratePolicy({ plan_approval: "risky" }).risk_threshold, 3);
  assert.equal(migratePolicy({ plan_approval: "never" }).risk_threshold, 10);
  assert.equal(migratePolicy({ plan_approval: "never", risk_threshold: 6 }).risk_threshold, 6);
  assert.equal("plan_approval" in migratePolicy({ plan_approval: "never" }), false);
  assert.equal("proposals" in migratePolicy({ proposals: "auto" }), false, "an older proposals setting is ignored");
  const policy = { auto_land: "low", auto_land_max_lines: 1, max_agents: 4, max_parallel_builds: 1, max_parallel_checks: 2, check_batch: 5, max_runs_per_day: 1, max_review_fixes: 0, min_confidence: 7, min_quality: 7, rebuild_below_quality: 5, stall_minutes: 10, pause_grace_minutes: 5, usage_threshold: 90, usage_gate: true, sensitive_paths: [] };
  for (const bad of [-1, 11, 2.5, "3"]) assert.throws(() => validatePolicy({ ...policy, risk_threshold: bad }), /risk_threshold/);
  assert.doesNotThrow(() => validatePolicy({ ...policy, risk_threshold: 0 }));
  for (const bad of [0, -1, 2.5, "4", undefined]) assert.throws(() => validatePolicy({ ...policy, risk_threshold: 3, max_agents: bad }), /max_agents/);
  assert.equal("build_floor_percent" in migratePolicy({ build_floor_percent: 50 }), false, "an older build floor is ignored");
  for (const bad of [0, -5, 2.5, "10"]) assert.throws(() => validatePolicy({ ...policy, risk_threshold: 3, stall_minutes: bad }), /stall_minutes/);
  for (const bad of [0, -1, 1.5, "2", undefined]) assert.throws(() => validatePolicy({ ...policy, risk_threshold: 3, max_parallel_checks: bad }), /policy\.max_parallel_checks must be a positive integer/);
  for (const bad of [0, -1, 1.5, "5", undefined]) assert.throws(() => validatePolicy({ ...policy, risk_threshold: 3, check_batch: bad }), /policy\.check_batch must be a positive integer/);
  assert.doesNotThrow(() => validatePolicy({ ...policy, risk_threshold: 3, check_batch: 1 }), "1 turns batching off");
  for (const bad of [-1, 2.5, "5", undefined]) assert.throws(() => validatePolicy({ ...policy, risk_threshold: 3, pause_grace_minutes: bad }), /pause_grace_minutes/);
  assert.doesNotThrow(() => validatePolicy({ ...policy, risk_threshold: 3, pause_grace_minutes: 0 }), "0 resumes stall checks at the wake");
});

test("a low suggested risk cannot change the risk used by the merge decision", () => {
  const issue = (risk, suggested_risk) => ({ risk, suggested_risk, type: "change", review: { status: "approve" }, patch: { check: "passed" } });
  const facts = { lines: 5, paths: ["a.js"] };
  const lowHint = mergeDecision(factory(3), issue(8, 1), facts);
  assert.equal(lowHint.auto, false);
  assert.match(lowHint.reasons[0], /risk 8 is above your threshold of 3/);
  assert.equal(mergeDecision(factory(3), issue(2, 10), facts).auto, true);
});

test("a workflow edit is rated 10, so only a threshold of 10 lets its plan through", () => {
  const created = [];
  const edit = { policy: { risk_threshold: 9 }, store: { createIssue: (issue) => { created.push(issue); return issue; } } };
  createFlowEdit(edit, "Add a stage");
  assert.equal(created[0].risk, 10);
  assert.equal(planGate(edit, created[0].risk), "plan_review");
  assert.equal(planGate(factory(10), created[0].risk), "ready");
});

test("the score thresholds are whole numbers from 0 to 10, and rebuilding stays at or below the minimum quality", () => {
  const policy = { risk_threshold: 3, auto_land: "low", auto_land_max_lines: 1, max_agents: 4, max_parallel_builds: 1, max_parallel_checks: 2, check_batch: 5, max_runs_per_day: 1, max_review_fixes: 0, min_confidence: 7, min_quality: 7, rebuild_below_quality: 5, stall_minutes: 10, pause_grace_minutes: 5, usage_gate: true, sensitive_paths: [] };
  for (const key of ["min_confidence", "min_quality", "rebuild_below_quality"]) {
    for (const bad of [-1, 11, 2.5, "7", undefined]) assert.throws(() => validatePolicy({ ...policy, [key]: bad }), new RegExp(key));
  }
  assert.throws(() => validatePolicy({ ...policy, min_quality: 4 }), /rebuild_below_quality \(5\) must not be above policy\.min_quality \(4\)/);
  assert.doesNotThrow(() => validatePolicy({ ...policy, min_quality: 4, rebuild_below_quality: 4 }), "both together are valid in either order");
  assert.doesNotThrow(() => validatePolicy({ ...policy, min_confidence: 0, min_quality: 0, rebuild_below_quality: 0 }), "0 never holds a patch for a score");
});
