// Sync conflicts: your branch and the factory's clone changed the same
// lines, so the clone could not take your commits. The factory opens a
// "sync" issue; an agent resolves the merge in a scratch clone
// (resolve_sync), a human approves the resolution, and the host lands it as
// a merge commit (land_merge). Until then merging and landing wait.
// laneHeld is that stop; driveLane, the idle reason and the waiting notes
// all use it.

import { CLOSED_STATES } from "./intake.mjs";

const TITLE = "Resolve the conflict between your branch and the factory's clone";
// Station keys the freeze holds. Labels stay as they are (the merge
// station is now Check); the tooltip is attached by these keys.
export const HOLD_STATIONS = ["check", "land"];

// The open conflict issue, if any.
export function conflictIssue(factory) {
  return factory.store.listIssues().find((issue) => issue.type === "sync" && !CLOSED_STATES.includes(issue.state)) ?? null;
}

// True when merging and landing must wait. This is driveLane's stop: your
// branch still needs a sync, that sync failed, and no approved resolution
// is ready to land. A failure that is not a conflict holds the lane too;
// conflictHold is null then, because there is no issue to name.
export function laneHeld(factory, issues = null) {
  // syncProblem first: it reads the stored sync record and calls git only
  // after a failed sync, while needsSync always calls git. This runs for
  // every waiting issue on every tick and API read.
  if (!factory.syncProblem?.() || !factory.repo?.needsSync?.()) return false;
  const list = issues ?? factory.store.listIssues();
  return !list.some((issue) => issue.type === "sync" && issue.state === "approved");
}

// The conflict issue holding the lane, or null when the lane is free or the
// failure has no issue yet.
export function conflictHold(factory, issues = null) {
  if (!laneHeld(factory, issues)) return null;
  return conflictIssue(factory);
}

export function conflictHoldText(factory, issue) {
  const branch = factory.baseBranch || "main";
  return `Merging and landing wait for ${issue.id}, which resolves a conflict between your ${branch} and the factory's commits.`;
}

function approveConflictText(id) {
  return `Approve ${id} to unblock merging`;
}

// What /api/status gives the Floor: the hold sentence, on the check and land
// station keys. Null when the lane is not held by a conflict issue.
export function laneHoldStatus(factory, issues = null) {
  const issue = conflictHold(factory, issues);
  if (!issue) return null;
  return { text: conflictHoldText(factory, issue), stations: HOLD_STATIONS };
}

// Activity says this once while the resolution waits in review, and drops it
// when the issue leaves review (approved, landed, or sent back). A later
// tick does not add another line.
export function noteConflictApproval(factory) {
  const state = factory.store.state;
  if (!state) return;
  const issue = conflictIssue(factory);
  const waiting = issue?.state === "review" ? issue : null;
  const notice = state.conflict_approval ?? null;
  if (!waiting) {
    if (!notice) return;
    delete state.conflict_approval;
    factory.store.saveState();
    return;
  }
  const text = approveConflictText(waiting.id);
  if (notice?.issue === waiting.id && notice.text === text) return;
  state.conflict_approval = {
    at: notice?.issue === waiting.id ? notice.at : new Date().toISOString(),
    issue: waiting.id,
    title: waiting.title ?? "",
    text,
  };
  factory.store.saveState();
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
    type: "sync", kind: "chore", priority: "high", risk: 10, tier: "deep", effort: "high", upstream,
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
