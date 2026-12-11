// The gate after the agent review: whether a patch may go to Integrate
// with no human, and every reason it waits for one, in plain words.

import { sensitivePaths, workflowPaths } from "../core/patch.mjs";
import { normalizeSafety } from "../core/safety.mjs";
import { scoreReasons } from "../core/scores.mjs";
import { megabytes } from "../core/text.mjs";
import { auditOrigin } from "./audits.mjs";
import { DEFAULT_FLOWS } from "./settle.mjs";
import { PARENT_UNREAD } from "./tighten.mjs";

// Decides whether a reviewed patch may land with no human. Every
// condition here is computed by the control plane; none is agent output
// except the review's status and the two scores, which can only say no.
export function mergeDecision(factory, issue, facts) {
  const policy = factory.policy;
  const reasons = [];
  if (issue.type === "flows") return { auto: false, reasons: ["workflow edits always need a human: these files define the factory's gates"] };
  if (facts.malformed) return { auto: false, reasons: [`the patch is malformed: ${facts.malformed}`] };
  if (factory.policyHeld) reasons.push(PARENT_UNREAD);
  else if (policy.auto_land === "off") reasons.push("automatic merging is turned off");
  const safety = normalizeSafety(issue.safety);
  if (safety < policy.min_safety) reasons.push(`safety ${safety} is below your minimum of ${policy.min_safety}`);
  if (issue.external && !issue.external.trusted) reasons.push(`it came from a ${issue.external.type} issue by ${issue.external.author || "an unknown author"}, whom the import did not mark trusted`);
  if (issue.untrusted) reasons.push(`it includes input from ${issue.untrusted}, which came from an author who is not trusted`);
  const audited = auditOrigin(issue);
  if (audited === issue.id) reasons.push(`it was filed by the ${issue.source.slice("audit:".length)} audit, and audit findings need a human to approve the patch`);
  else if (audited) reasons.push(`it includes input from ${audited}, which an audit filed, and audit findings need a human to approve the patch`);
  if (issue.review.status !== "approve") reasons.push(`the reviewing agent says "${issue.review.status}"`);
  // The builder's tests; Integrate runs the full tests before anything lands.
  if (issue.patch.check === "failed") reasons.push("the tests that cover the change failed in the build");
  if (facts.lines > policy.auto_land_max_lines) reasons.push(`${facts.lines} changed lines is over the limit of ${policy.auto_land_max_lines}`);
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


// After the agent review: approved and waiting for Integrate when the
// gates let it go alone, else waiting for a person in Review.
export async function landOrReview(factory, issue, facts) {
  issue.merge = factory.mergeDecision(issue, facts);
  if (issue.merge.auto) {
    issue.approved_patch_id = facts.id;
    issue.approved_change_id = facts.change ?? "";
    const scores = [`safety ${issue.safety}`, issue.confidence && `confidence ${issue.confidence.score}`, issue.quality && `quality ${issue.quality.score}`].filter(Boolean);
    const met = `${scores.length > 1 ? `${scores.slice(0, -1).join(", ")} and ${scores.at(-1)} meet` : `${scores[0]} meets`} your minimum`;
    await factory.store.transition(issue, "approved", "agent", `${met}, agent recommends landing, guardrails pass: approved without review; waiting for Integrate`);
  } else {
    await factory.store.transition(issue, "review", "agent", `needs your review: ${issue.merge.reasons.join("; ")}`);
  }
}
