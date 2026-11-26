// Keeps waiting patches fresh, so the lane never waits on an agent.
//
// After each landing the clone moves, and a reviewed patch made on the old
// commit may no longer replay. Before, the lane found that out on the
// patch's turn and ran the check's agent inside the lane, one patch at a time,
// while everything behind it waited. Now:
//
// - whether a reviewed patch replays cleanly on the clone's head is checked
//   with a script (Repo.replaysCleanly, a throwaway index) and cached per
//   head and patch, so it runs once per landing;
// - a patch that conflicts takes an ordinary agent slot as a "rebase": the
//   check's def in rebase mode, off the lane, without the check (the
//   lane runs it later on the exact tree that lands). Several can run at
//   once, next to builds and reviews;
// - the lane only takes patches that replay cleanly (nextToCheck), so what
//   it runs there is the check (a replay and the full check), then landing;
//   several such patches may share one replay and check (batch.mjs).
//
// A rebased patch is stored unchecked: it stays reviewed, and only the
// check, alone or in a batch, which runs the full check, can approve it
// again, so what lands
// is still exactly what was checked. An approval survives a rebase under
// the same rule as a replay in the lane (compareReplay): the same change,
// or only its context, with the rebasing agent recommending merge.

import { compareReplay } from "../core/patch.mjs";
import { clip } from "../core/text.mjs";

// The label a rebase run stores: a key the UI names "rebase".
export const REBASE = "rebase";

// At most this many rebases run at once, so builds keep their slots.
export const MAX_REBASES = 2;
// After this many failed rebases of one patch, the lane resolves its
// conflicts itself, as it did before (an agent in the lane).
const MAX_REBASE_FAILURES = 2;

// Whether the issue's patch replays cleanly on the clone's head, cached
// per head and patch id in memory: a restart only costs one check each.
export function replaysOnHead(factory, issue) {
  const head = factory.repo.head();
  const id = issue.patch?.id ?? "";
  factory.replayCache ??= new Map();
  const cached = factory.replayCache.get(issue.id);
  if (cached && cached.head === head && cached.id === id) return cached.clean;
  const text = factory.store.readPatch(issue.id);
  const clean = issue.patch?.base_sha === head || (text !== null && factory.repo.replaysCleanly(text));
  factory.replayCache.set(issue.id, { head, id, clean });
  return clean;
}

// A reviewed patch whose replay conflicts and that a rebase should
// refresh before the lane takes it. Sync resolutions and patches that
// failed to rebase twice keep the old path.
export function needsRebase(factory, issue) {
  if (issue.state !== "reviewed" || !issue.patch || issue.type === "sync") return false;
  if (issue.rebasing || (issue.rebase_failures ?? 0) >= MAX_REBASE_FAILURES) return false;
  return !replaysOnHead(factory, issue);
}

// A rebased patch an older build sent to review before its check ran:
// nobody can approve it there, so it goes back to the check's queue.
export function releaseUnchecked(factory, issue) {
  // patch.stage is stored with the patch; issue.rebased does not survive a restart.
  if (issue.state !== "review" || issue.patch?.stage !== "rebased" || issue.patch?.check !== "not run") return false;
  factory.store.transition(issue, "reviewed", "factory", "a rebased patch runs the check before your review");
  return true;
}

// Whether the lane should wait for a rebase instead of merging the issue.
export function waitsForRebase(factory, issue) {
  return Boolean(issue.rebasing) || needsRebase(factory, issue);
}

// Starts a rebase: the check's def in rebase mode, off the lane, with
// no check. The issue stays reviewed; `rebasing` holds the run.
export async function startRebase(factory, issue) {
  const [def, args] = factory.stageCall("check", issue);
  const run = await factory.dispatch(def, { ...args, check_cmd: "true", mode: "rebase" }, { issue: issue.id, stage: "rebase", lane: false, label: REBASE });
  issue.rebasing = run.run_id;
  delete issue.waiting;
  issue.runs.push({ run_id: run.run_id, def, started_at: new Date().toISOString(), status: "running", label: REBASE });
  factory.store.say(issue, "factory", "comment", `The patch no longer replays on the newest commit (${String(factory.repo.head()).slice(0, 10)}); an agent is rebasing it before the check.`);
  factory.store.saveIssue(issue);
}

// Settles a rebase run, whatever its status. A finished one stores the
// rebased patch unchecked; anything else leaves the old patch and counts
// a failure, so after two the lane takes it as before.
export function settleRebaseRun(factory, entry, run, status, text) {
  const issue = factory.store.getIssue(entry.issue);
  if (!issue || issue.rebasing !== entry.run_id) return;
  delete issue.rebasing;
  const record = issue.runs.find((item) => item.run_id === entry.run_id);
  if (record) record.status = status;
  if (issue.state !== "reviewed") {
    factory.store.saveIssue(issue);
    return;
  }
  // Cut off by a restart: nothing went wrong, so it is simply tried again.
  if (status === "interrupted") {
    factory.store.saveIssue(issue);
    return;
  }
  if (status !== "succeeded") {
    issue.rebase_failures = (issue.rebase_failures ?? 0) + 1;
    factory.store.say(issue, "factory", "comment", `The rebase did not finish (${status}): ${clip(text, 400) || "no details"}. ${issue.rebase_failures >= MAX_REBASE_FAILURES ? "The check resolves the conflicts itself next." : "It is tried again."}`);
    factory.store.saveIssue(issue);
    return;
  }
  try {
    rebased(factory, issue, factory.parseResult(run), run);
  } catch (error) {
    issue.rebase_failures = (issue.rebase_failures ?? 0) + 1;
    factory.store.say(issue, "factory", "comment", `The rebase could not be used: ${clip(error.message, 400)}`);
    factory.store.saveIssue(issue);
  }
}

function rebased(factory, issue, result, run) {
  const approved = { id: issue.approved_patch_id, change: issue.approved_change_id ?? "" };
  const facts = factory.takePatch(issue, run, result, "rebased");
  // Not checked yet: the check runs the full check on the tree that lands.
  issue.patch.check = "not run";
  issue.rebase_failures = 0;
  // Shown on the issue: an agent resolved this patch's conflicts off the lane.
  issue.rebased = { base: String(issue.patch.base_sha), run_id: run.run_id, at: new Date().toISOString() };
  const base = String(issue.patch.base_sha).slice(0, 10);
  if (approved.id) {
    const replay = compareReplay(approved, facts);
    const agreed = String(result.recommendation ?? "merge") === "merge";
    if (replay === "same" || (replay === "context" && agreed)) {
      // The approval follows the rebased patch; the check compares
      // with it and keeps it once the check passes.
      issue.approved_patch_id = facts.id;
      issue.approved_change_id = facts.change;
      factory.store.say(issue, "factory", "comment", `Rebased onto ${base}; ${replay === "same" ? "the change is the same" : "only surrounding code changed"}, so your approval stands. It lands after the check.`);
      factory.store.saveIssue(issue);
      return;
    }
    // The change itself moved, so the approval no longer applies. The patch
    // stays reviewed: the check runs the full check and its gates send it
    // to you. Sending it to review here held an unchecked patch nobody could
    // approve.
    issue.approved_patch_id = "";
    issue.approved_change_id = "";
    factory.store.say(issue, "factory", "comment", `Rebased onto ${base}; the change itself changed, so your earlier approval no longer applies. It waits for the check, then for your review.`);
    factory.store.saveIssue(issue);
    return;
  }
  factory.store.say(issue, "factory", "comment", `Rebased onto ${base}; it waits for the check.`);
  factory.store.saveIssue(issue);
}
