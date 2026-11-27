// The control plane reads deep_from_risk and the stage budgets from the
// workflows' lib/agents.jh, and passes build and review the tier by risk.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { agentPolicy, budgetMinutes, deepFromRisk, parsePolicy, riskTier, stageOfDef } from "./agent-policy.mjs";
import { stageCall } from "./stages.mjs";

function clone(text) {
  const dir = mkdtempSync(join(tmpdir(), "agent-policy-"));
  mkdirSync(join(dir, "flows", "lib"), { recursive: true });
  if (text !== null) writeFileSync(join(dir, "flows", "lib", "agents.jh"), text);
  return { config: { cloneDir: dir, flowsRel: "flows" } };
}

test("the shipped agents.jh names every constant the factory reads", () => {
  const values = parsePolicy(readFileSync(new URL("../../flows/lib/agents.jh", import.meta.url), "utf8"));
  assert.equal(values.deep_from_risk, "7");
  assert.equal(values.claude_session_max_percent, "90");
  assert.equal(values.claude_week_max_percent, "95");
  assert.equal(values.deep_claude_week_max_percent, "85");
  for (const stage of ["triage", "build", "rewire", "review", "integrate", "audit"]) assert.match(values[`budget_${stage}_minutes`], /^\d+$/, stage);
  assert.equal(values.budget_build_minutes, "60");
});

test("budgets come from the clone's agents.jh, by the run's def, and a scheduled agent run has the audit budget", () => {
  const factory = clone('const budget_build_minutes = "60"\nconst budget_audit_minutes = "25"\nconst budget_review_minutes = "soon"\n');
  factory.defParams = { docs_parity: ["docs_paths", "readings"], import_github_issues: ["project"] };
  assert.equal(budgetMinutes(factory, "build"), 60);
  assert.equal(budgetMinutes(factory, { def: "docs_parity", schedule: "docs" }), 25, "every scheduled def that takes readings shares the audit budget");
  assert.equal(budgetMinutes(factory, { def: "import_github_issues", schedule: "lint" }), null, "a scheduled script calls no agent: no budget");
  assert.equal(budgetMinutes(factory, "docs_parity"), null, "the factory knows no audit def by name");
  assert.equal(budgetMinutes(factory, "review"), null, "not a positive number: no budget");
  assert.equal(budgetMinutes(factory, "triage"), null, "not named: no budget");
  assert.equal(budgetMinutes(factory, "land"), null, "a def with no stage has no budget");
  assert.equal(budgetMinutes(clone(null), "build"), null, "no agents.jh: no budget");
});

test("a change to agents.jh applies at once", () => {
  const factory = clone('const budget_triage_minutes = "10"\n');
  assert.equal(budgetMinutes(factory, "triage"), 10);
  const file = join(factory.config.cloneDir, "flows", "lib", "agents.jh");
  writeFileSync(file, 'const budget_triage_minutes    = "15"   # longer now\n');
  assert.equal(agentPolicy(factory).budget_triage_minutes, "15");
  assert.equal(budgetMinutes(factory, "triage"), 15);
});

test("build and review get the deep tier from deep_from_risk up", () => {
  const factory = clone('const deep_from_risk = "7"\n');
  assert.equal(riskTier(factory, { risk: 7 }), "deep");
  assert.equal(riskTier(factory, { risk: 6 }), "quick");
  assert.equal(riskTier(factory, { risk: "" }), "deep", "an unreadable risk is 10");
  assert.equal(deepFromRisk(clone('const deep_from_risk = "4"\n')), 4);
  assert.equal(riskTier(clone('const deep_from_risk = "4"\n'), { risk: 5 }), "deep");
  assert.equal(deepFromRisk(clone(null)), 7, "the shipped default");
  assert.equal(stageOfDef("check_patch"), "integrate"); // stored def name
});

test("the build and its review are passed the tier by risk, not triage's", () => {
  const factory = {
    ...clone('const deep_from_risk = "7"\n'),
    check: "npm test",
    forAgent: (text) => text,
    handoff: () => "/handoff/I-1.patch",
    referencedIssues: () => "",
    builderFeedback: () => "",
    withRequests: (_issue, text) => text,
  };
  const issue = { id: "I-1", title: "t", plan: "p", body: "", type: "change", tier: "deep", effort: "low", risk: 3, patch: { base_sha: "abc", check: "passed" }, thread: [] };
  assert.equal(stageCall(factory, "build", issue)[1].tier, "quick");
  assert.equal(stageCall(factory, "review", issue)[1].tier, "quick", "the build's tier; review.jh crosses it");
  assert.equal(stageCall(factory, "build", { ...issue, risk: 8 })[1].tier, "deep");
});
