// Settling the check: the replayed patch, and whether an earlier approval
// still stands. takePatch's stage argument stays "merged" (stored stage id
// on the patch snapshot), so old ledgers load.

import { compareReplay, filesMoved, inspectPatch, takeKeyChanges } from "../core/patch.mjs";
import { reviewFrom, reviewHighlights } from "./settle.mjs";

// The files a replay changed only around the hunks, for the history: those
// whose part differs from the patch it replaced, at most five named.
function contextFiles(earlierText, facts) {
  const moved = earlierText === null ? [] : filesMoved(inspectPatch(earlierText), facts);
  const files = moved.length ? moved : facts.paths;
  return `${files.slice(0, 5).join(", ")}${files.length > 5 ? ` and ${files.length - 5} more` : ""}`;
}

// `artifact` names the patch in the run's artifacts: a batch check writes
// one per issue (batch.mjs), and each is settled here like one check.
export function settleMerge(factory, issue, result, run, artifact = "changes.patch") {
  const approved = { id: issue.approved_patch_id, change: issue.approved_change_id ?? "" };
  // Read before takePatch replaces it: the history names the files moved.
  const earlierText = approved.id ? factory.store.readPatch(issue.id) : null;
  const earlier = issue.review;
  const facts = factory.takePatch(issue, run, result, "merged", artifact);
  const conflicts = String(result.conflicts ?? "none");
  // A clean replay that passes the check keeps the earlier review. When the
  // replay needed an agent, or the check fails, the check's verdict is
  // the one that counts.
  const kept = earlier && conflicts === "none" && issue.patch.check === "passed";
  issue.review = kept ? { ...earlier, conflicts, highlights: reviewHighlights(earlier.highlights, facts.paths) } : reviewFrom(result, facts.paths, run);
  issue.key_changes = takeKeyChanges(issue.key_changes, result, factory.store.readPatch?.(issue.id) ?? "", "patch");
  if (!kept) factory.scoreReview(issue, result);
  if (factory.refusesPaths(issue, facts, "check")) return;

  if (issue.type === "patch" && issue.patch.check !== "passed") {
    // No agent rewrites a submitted patch unless you send it to build.
    issue.approved_patch_id = "";
    issue.approved_change_id = "";
    factory.needsAttention(issue, "reviewed",
      `The check command ${issue.patch.check || "did not run"} once the submitted patch was replayed on ${String(issue.patch.base_sha).slice(0, 12) || "the current commit"}. See the check output in this run's log. Send to build has an agent fix it, keeping the submitted patch; Retry runs the check again.`,
      "the check fails on the submitted patch");
    return;
  }

  if (approved.id) {
    // A human approved this change before the base moved. If replaying it
    // changed nothing but line numbers, or only the unchanged lines around
    // its hunks, that approval still stands once the check passes on the
    // new tree. When the replay needed an agent, its reviewer must agree.
    const replay = compareReplay(approved, facts);
    const passed = issue.patch.check === "passed";
    if (replay === "same" && passed) {
      factory.store.transition(issue, "approved", "factory", "replayed on the new base unchanged; your approval stands");
      return;
    }
    const agreed = kept || issue.review.recommendation === "merge";
    if (replay === "context" && passed && agreed) {
      factory.store.transition(issue, "approved", "factory", `replayed on the new base; only surrounding code changed (files: ${contextFiles(earlierText, facts)}); your approval stands`);
      return;
    }
    issue.approved_patch_id = "";
    issue.approved_change_id = "";
    issue.merge = {
      auto: false,
      reasons: [replay === "changed" ? "the patch changed while it was replayed on a newer base, so it needs your review again"
        : !passed ? "the check command fails on the new base"
          : `the agent reviewing the replay on the new base recommends "${issue.review.recommendation}"`],
    };
    factory.store.transition(issue, "review", "factory", issue.merge.reasons[0]);
    return;
  }

  if (factory.sendBack(issue)) return;

  issue.merge = factory.mergeDecision(issue, facts);
  if (issue.merge.auto) {
    issue.approved_patch_id = facts.id;
    issue.approved_change_id = facts.change;
    const scores = [issue.confidence && `confidence ${issue.confidence.score}`, issue.quality && `quality ${issue.quality.score}`].filter(Boolean);
    const met = scores.length ? `, ${scores.join(" and ")} meet${scores.length === 1 ? "s" : ""} your minimum` : "";
    factory.store.transition(issue, "approved", "agent", `risk ${issue.risk} is within your threshold${met}, agent recommends landing, guardrails pass: landing without review`);
  } else {
    factory.store.transition(issue, "review", "agent", `needs your review: ${issue.merge.reasons.join("; ")}`);
  }
}
