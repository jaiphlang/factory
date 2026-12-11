// Risk became safety, on the reverse scale: safety = 11 - risk.
//
// factory.json: policy.risk_threshold T becomes policy.min_safety 11 - T,
// committed alone the way 0005 renames keys, with one Activity note. The
// new name wins when both are set. A second run changes nothing.
//
// Issues are not rewritten: the store converts each as it loads it
// (remapRisk in ledger/issue-shape.mjs), whatever the backend, and an issue
// says safety once it is next written. History rows keep their risk notes:
// the history log is append-only.
//
// This release changed the shipped workflows (the scorer files, and triage
// answering safety), so this also opens the workflow-upgrade issue as 0003
// does; one already filed for this version is not filed again.

import { openWorkflowUpgrade } from "./0003-workflow-upgrade.mjs";
import { commitFactoryRewrite, rewritePolicyKeys } from "./0005-land-keys.mjs";

export const id = "0009-safety";
export const touches = ["factory.json", "ledger"];

function fromRisk(oldKey, newKey, value) {
  if (!Number.isInteger(value) || value < 0 || value > 10) throw new Error(`policy.${oldKey} must be a whole number from 0 to 10 to become policy.${newKey}`);
  return 11 - value;
}

export function rewriteSafetyKeys(raw) {
  return rewritePolicyKeys(raw, [["risk_threshold", "min_safety"]], fromRisk);
}

export async function up(ctx) {
  await commitFactoryRewrite(ctx, rewriteSafetyKeys);
  return openWorkflowUpgrade(ctx);
}
