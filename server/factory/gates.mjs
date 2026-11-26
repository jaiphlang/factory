// The gate at the end of the merge step: whether a reviewed patch may land
// with no human, and every reason it waits for one, in plain words.

import { sensitivePaths, workflowPaths } from "../core/patch.mjs";
import { normalizeRisk } from "../core/risk.mjs";
import { scoreReasons } from "../core/scores.mjs";
import { megabytes } from "../core/text.mjs";
import { auditOrigin } from "./audits.mjs";
import { DEFAULT_FLOWS } from "./settle.mjs";
import { PARENT_UNREAD } from "./tighten.mjs";

function recommendationReason(recommendation) {
  if (recommendation === "replan") return "the reviewing agent says the plan itself is wrong (\"replan\")";
  return `the reviewing agent says "${recommendation}"`;
}

// Decides whether a reviewed patch may land with no human. Every
// condition here is computed by the control plane; none is agent output
// except the recommendation and the two scores, which can only say no.
export function mergeDecision(factory, issue, facts) {
  const policy = factory.policy;
  const reasons = [];
  if (issue.type === "flows") return { auto: false, reasons: ["workflow edits always need a human: these files define the factory's gates"] };
  if (facts.malformed) return { auto: false, reasons: [`the patch is malformed: ${facts.malformed}`] };
  if (factory.policyHeld) reasons.push(PARENT_UNREAD);
  else if (policy.auto_merge === "off") reasons.push("automatic merging is turned off");
  const risk = normalizeRisk(issue.risk);
  if (risk > policy.risk_threshold) reasons.push(`risk ${risk} is above your threshold of ${policy.risk_threshold}`);
  if (issue.external && !issue.external.trusted) reasons.push(`it came from a ${issue.external.type} issue by ${issue.external.author || "an unknown author"}, who is not in the import schedule's trusted_authors`);
  if (issue.untrusted) reasons.push(`it includes input from ${issue.untrusted}, which came from an author who is not trusted`);
  const audited = auditOrigin(issue);
  if (audited === issue.id) reasons.push(`it was filed by the ${issue.source.slice("audit:".length)} audit, and audit findings need a human to approve the patch`);
  else if (audited) reasons.push(`it includes input from ${audited}, which an audit filed, and audit findings need a human to approve the patch`);
  if (issue.review.recommendation !== "merge") reasons.push(recommendationReason(issue.review.recommendation));
  if (issue.patch.check !== "passed") reasons.push(`the check command ${issue.patch.check || "did not run"}`);
  if (facts.lines > policy.auto_merge_max_lines) reasons.push(`${facts.lines} changed lines is over the limit of ${policy.auto_merge_max_lines}`);
  if (issue.patch.oversize) reasons.push(`the patch is ${megabytes(issue.patch.oversize.bytes)}, too large to review on the page (largest: ${issue.patch.oversize.largest[0]?.path ?? "?"})`);
  const sensitive = sensitivePaths(facts.paths, policy.sensitive_paths);
  if (sensitive.length) reasons.push(`it touches ${sensitive.slice(0, 5).join(", ")}${sensitive.length > 5 ? ", …" : ""}`);
  // The served workflows define the factory's gates, wherever they live.
  const workflows = workflowPaths(facts.paths, factory.config?.flowsRel ?? DEFAULT_FLOWS);
  if (workflows.length) reasons.push(`it changes the factory's own workflows (${workflows.slice(0, 3).join(", ")}${workflows.length > 3 ? ", …" : ""}), which always need a human`);
  // Scores come last and only add reasons: none of the checks above is skipped.
  reasons.push(...scoreReasons(policy, issue));
  return { auto: reasons.length === 0, reasons };
}

