// Sync conflicts: your branch and the factory's clone changed the same
// lines, so the clone could not take your commits. The factory opens a
// "sync" issue; an agent resolves the merge in a scratch clone
// (resolve_sync), a human approves the resolution, and the host lands it as
// a merge commit (land_merge). Until then merging and landing wait.

import { CLOSED_STATES } from "./intake.mjs";

const TITLE = "Resolve the conflict between your branch and the factory's clone";

// The open conflict issue, if any.
export function conflictIssue(factory) {
  return factory.store.listIssues().find((issue) => issue.type === "sync" && !CLOSED_STATES.includes(issue.state)) ?? null;
}

// Opens the issue for a conflict the sync reported, or points the open one
// at your newest commit when it has not started resolving yet.
export function openConflictIssue(factory, { ours, upstream, files }) {
  const list = files.map((file) => `- ${file}`).join("\n");
  const body = `Your ${factory.baseBranch} and the factory's clone both changed these files, so the clone could not take your commits:\n\n${list}\n\nAn agent merges your commit ${upstream.slice(0, 10)} into the clone's ${ours.slice(0, 10)} in a scratch copy, resolves the conflicts keeping both sides, and runs the check. You approve the result; it lands as a merge commit.`;
  const open = conflictIssue(factory);
  if (open) {
    if (["ready", "attention"].includes(open.state) && open.upstream !== upstream) {
      open.upstream = upstream;
      open.body = body;
      factory.store.say(open, "factory", "comment", `Your ${factory.baseBranch} moved; resolving against ${upstream.slice(0, 10)} now.`);
      factory.store.saveIssue(open);
    }
    return open;
  }
  const issue = factory.store.createIssue({
    title: TITLE, body, plan: body, source: "factory", by: "factory", state: "ready",
    type: "sync", kind: "chore", risk: 10, tier: "deep", effort: "high", upstream,
    note: `conflict in ${files.length} file(s)`,
  });
  factory.log(`sync conflict in ${files.join(", ")}; opened ${issue.id} to resolve it`);
  return issue;
}

// The agent's resolution: always a human's decision, never merged alone.
export function settleConflictBuild(factory, issue, result, run) {
  const facts = factory.takePatch(issue, run, result, "built");
  if (factory.refusesMalformed(issue, facts, "build")) return;
  const conflicts = String(result.conflicts ?? "").split(/\s*\n\s*/).filter(Boolean);
  issue.feedback = "";
  issue.approved_patch_id = "";
  issue.approved_change_id = "";
  issue.review = {
    recommendation: "unsure",
    summary: String(result.summary ?? "").trim() || "The agent resolved the conflicts.",
    notes: `Conflicts were in: ${conflicts.join(", ") || "(none listed)"}.`,
    highlights: conflicts.filter((path) => facts.paths.includes(path)).slice(0, 5).map((path) => ({ path, note: "had a conflict" })),
  };
  issue.merge = { auto: false, reasons: [`an agent resolved a merge conflict between your ${factory.baseBranch} and the factory's commits: check how it combined them`] };
  factory.store.transition(issue, "review", "agent", `conflicts resolved: ${facts.paths.length} file(s), check ${result.check}`);
}

// When your branch and the clone agree again (you merged by hand, or the
// conflict went away), an open conflict issue that is not running is closed.
export function closeStaleConflict(factory) {
  const open = conflictIssue(factory);
  if (!open || ["building", "landing"].includes(open.state)) return;
  factory.store.transition(open, "rejected", "factory", "your branch and the factory's clone agree again; nothing to resolve");
}
