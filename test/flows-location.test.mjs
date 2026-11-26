// The "flows" setting: a repository can serve workflows it keeps outside
// .jaiph/factory/flows. The guardrails follow them there.

import assert from "node:assert/strict";
import { test } from "node:test";

import { forbiddenForChange, forbiddenForFlows, workflowPaths } from "../server/core/patch.mjs";
import { mergeDecision } from "../server/factory/gates.mjs";
import { changesWorkflows } from "../server/factory/settle.mjs";
import { applyFlowsSetting } from "../server/workspace/config.mjs";

test("the setting names a directory inside the repository", () => {
  const config = applyFlowsSetting({ cloneDir: "/clone" }, "flows/");
  assert.equal(config.flowsRel, "flows");
  assert.equal(config.entry, "/clone/flows/factory.jh");
  assert.equal(applyFlowsSetting({ cloneDir: "/clone" }).flowsRel, ".jaiph/factory/flows");
  for (const bad of ["/etc", "../outside", "a/../b", ".jaiph/factory/state/x", ".jaiph/runs", ""]) {
    assert.throws(() => applyFlowsSetting({ cloneDir: "/clone" }, bad), /"flows" must be a directory inside the repository/, bad);
  }
});

test("a workflow edit may change the workflows directory, an ordinary issue may too", () => {
  assert.deepEqual(forbiddenForFlows(["flows/lib/agents.jh", ".jaiph/factory/skills.json"], "flows"), []);
  assert.deepEqual(forbiddenForFlows(["server/main.mjs"], "flows"), ["server/main.mjs"]);
  assert.deepEqual(forbiddenForFlows([".jaiph/factory/flows/x.jh"]), []);
  assert.deepEqual(forbiddenForChange(["flows/lib/agents.jh"]), []);
  assert.deepEqual(workflowPaths(["flows/lib/agents.jh", "flowsy.md", "server/x.mjs"], "flows"), ["flows/lib/agents.jh"]);
});

function factoryWith(flowsRel) {
  return {
    config: { flowsRel },
    policy: { auto_land: "low", risk_threshold: 3, auto_land_max_lines: 200, sensitive_paths: [] },
  };
}

const lowRisk = { type: "change", risk: 1, review: { recommendation: "merge" }, patch: { check: "passed", paths: ["flows/lib/agents.jh"] } };

test("a change to the served workflows never merges without a human", () => {
  const decision = mergeDecision(factoryWith("flows"), lowRisk, { paths: ["flows/lib/agents.jh"], lines: 2 });
  assert.equal(decision.auto, false);
  assert.match(decision.reasons.join(" "), /changes the factory's own workflows \(flows\/lib\/agents\.jh\)/);
  assert.equal(mergeDecision(factoryWith("flows"), lowRisk, { paths: ["server/x.mjs"], lines: 2 }).auto, true);
});

test("a differently cased path to the workflows or CI still needs a human", () => {
  for (const path of [".JAIPH/factory/flows/x.jh", ".Jaiph/factory/flows/x.jh", ".GITHUB/workflows/ci.yml"]) {
    const decision = mergeDecision(factoryWith(".jaiph/factory/flows"), lowRisk, { paths: [path], lines: 2 });
    assert.equal(decision.auto, false, path);
    assert.match(decision.reasons.join(" "), /it touches /, path);
  }
  const workflows = mergeDecision(factoryWith(".jaiph/factory/flows"), lowRisk, { paths: [".JAIPH/factory/flows/x.jh"], lines: 2 });
  assert.match(workflows.reasons.join(" "), /changes the factory's own workflows/);
  assert.equal(mergeDecision(factoryWith(".jaiph/factory/flows"), lowRisk, { paths: ["src/jaiph.js"], lines: 2 }).auto, true);
});

test("landing a change to the served workflows validates them", () => {
  assert.equal(changesWorkflows(factoryWith("flows"), lowRisk), true);
  assert.equal(changesWorkflows(factoryWith("flows"), { ...lowRisk, patch: { paths: ["server/x.mjs"] } }), false);
  assert.equal(changesWorkflows(factoryWith("flows"), { type: "flows", patch: { paths: [] } }), true);
});
