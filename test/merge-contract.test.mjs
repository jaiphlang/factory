// The merge step checks a patch against the running factory's contract
// before agent and human review spend time on it. The check itself is
// tested on real workflows in flows/contract.test.jh; these tests cover
// what the control plane does with its verdict, and the prompts that state
// the rule.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { mergeDecision } from "../server/factory/gates.mjs";
import { settleMerge } from "../server/factory/settle.mjs";
import { sendBack } from "../server/factory/verdicts.mjs";

const flow = (name) => readFileSync(new URL(`../flows/${name}`, import.meta.url), "utf8");

// What flows/merge.jh returns when the patch changes a required def.
const broken = {
  check: "failed",
  conflicts: "none",
  recommendation: "reject",
  verdict_reason: "The patch changes a def the running factory calls, so landing would refuse it.",
  summary: "The patch changes a def the running factory calls, so landing would refuse it.",
  notes: "factory.jh breaks the running factory's contract:\n- land: parameters changed from (id, patch, base_sha, kind) to (id, patch, base_sha, kind, author); the running factory still calls the old ones",
  highlights: "[]",
};

function settle(issue) {
  const moves = [];
  const factory = {
    policy: { risk_threshold: 3, auto_merge: "low", auto_merge_max_lines: 200, sensitive_paths: [], max_review_fixes: 2, rebuild_below_quality: 5 },
    takePatch: (target, _run, result) => { target.patch = { check: result.check }; return { id: "p1", paths: ["flows/factory.jh"], lines: 2 }; },
    refusesPaths: () => false,
    store: { transition: (_issue, state, _by, note) => moves.push({ state, note }), say() {} },
  };
  factory.mergeDecision = (target, facts) => mergeDecision(factory, target, facts);
  // settleMerge records the reviewer's quality score (I-0182; none here)
  // and sends a rejected patch back through sendBack.
  factory.scoreReview = () => {};
  factory.sendBack = (target) => sendBack(factory, target);
  settleMerge(factory, issue, broken, { run_id: "r2" });
  return moves;
}

test("a patch the merge step finds breaking the contract goes back to build, naming the def", () => {
  // Reviewed already: the merge step ran in rebase mode.
  const issue = { id: "I-1", type: "change", risk: 2, approved_patch_id: "", review: { recommendation: "merge", notes: "", highlights: [] } };
  const moves = settle(issue);
  assert.deepEqual(moves.map((move) => move.state), ["ready"]);
  assert.match(moves[0].note, /sent back to build/);
  assert.match(issue.feedback, /land: parameters changed from \(id, patch, base_sha, kind\) to \(id, patch, base_sha, kind, author\)/);
});

test("the merge step checks the contract in both modes, before a clean rebase can pass", () => {
  const source = flow("merge.jh");
  const run = source.slice(source.indexOf("export def run("));
  assert.ok(run.indexOf("contract.broken_in(") > 0, "merge.run checks the contract");
  assert.ok(run.indexOf("contract.broken_in(") < run.indexOf('if mode == "rebase"'), "before the rebase mode returns");
});

test("the builder prompt lists the required defs from contract.json, with the rule", () => {
  const source = flow("build.jh");
  assert.match(source, /const required = contract\.contract_script\("list"\)/);
  const block = source.slice(source.indexOf("<factory_contract>"), source.indexOf("</factory_contract>"));
  assert.match(block, /\$\{required\}/);
  assert.match(block.replace(/\s+/g, " "), /Never remove one or change its parameters: the merge step refuses that patch\. Add a new optional def instead, or make the change in two steps\./);
});

test("the review prompts flag a change to a required def as blocking", () => {
  const source = flow("merge.jh");
  const role = source.slice(source.indexOf("const reviewer_role"), source.indexOf("const resolver_role")).replace(/\s+/g, " ");
  assert.match(role, /A change to the name or parameters of a def the running factory calls \(listed under <factory_contract>\) is a blocking finding: recommend "reject" and name the def\./);
  // review_alone (review_patch) and run (review_merge) share this prompt.
  const review = source.slice(source.indexOf("def review("), source.indexOf("script field"));
  assert.match(review, /\$\{reviewer_role\}/);
  assert.match(review, /<factory_contract>\s*\$\{required\}\s*<\/factory_contract>/);
});
