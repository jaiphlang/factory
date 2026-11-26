// Checking waiting patches as a batch: several reviewed patches share one
// replay and one full check instead of a merge each.
//
// When the lane frees up and the patch it would take next can share a
// batch, up to policy.check_batch patches that each replay cleanly on the
// clone's head go together (approved replays only, while any wait). The
// check_batch def replays them in order in one scratch clone and runs the
// check and the contract check once on the combined tree. Then:
//
// - passed: each patch is settled as the check settles one (settleMerge)
//   with its replayed patch. One with no review yet waits for its own
//   agent review; one already reviewed is gated as before. Approved and
//   auto-approved patches land in order while every patch before them is
//   still in the batch. A patch sent back to build ends that chain. One
//   still in agent review, or waiting for a person, holds the ones after
//   it: they are not sent back to the check;
// - failed: bisection checks shorter cumulative prefixes of the same list,
//   so every tree it checks is one that can land, until the first failing
//   patch is found. That patch goes back to build with the output, the
//   passing prefix is settled, and the patches after it wait for the lane;
// - a patch that conflicts with the ones before it leaves the batch and
//   takes the check alone (nextToCheck), as before batches.
//
// Each check is recorded in Activity with its patches and duration. The def
// runs scripts only, so it is not counted against the daily agent budget.

import { clip } from "../core/text.mjs";
import { serves } from "./stages.mjs";

export const BATCH_DEF = "check_batch";
// Types that keep their own merge path: a submitted patch waits for you
// when its check fails, a workflow edit has no check, a sync has its own.
const ALONE = ["patch", "flows", "sync"];

// Whether a reviewed patch may share a batch: an ordinary issue, reviewed
// already (so the check would call no agent), not left out of a batch
// with this same patch, and replaying cleanly on the clone's head.
function batchable(factory, issue) {
  if (ALONE.includes(issue.type) || !issue.patch?.id) return false;
  if (issue.batch_conflict === issue.patch.id) return false;
  // A review already stored (a re-check, or an issue in flight at the
  // switch) shares a batch as before. So does a patch with no review yet:
  // one check, then each patch is reviewed. One that must not be reviewed
  // again but has no review stored cannot share a batch.
  if (issue.review_before_check && !issue.review) return false;
  return factory.replaysOnHead(issue);
}

// The patches the lane checks together when it would merge `first` next, in
// merge order, or null to merge `first` alone: batching is off
// (check_batch 1), the workflows have no check_batch def, a batch on this
// head failed to run, or fewer than two patches can share one. Approved
// replays never share a batch with patches not approved yet.
export function batchToMerge(factory, issues, first) {
  const size = factory.policy.check_batch ?? 1;
  if (!first || size < 2 || !serves(factory, BATCH_DEF)) return null;
  if (factory.batchOff && factory.batchOff === factory.repo.head()) return null;
  if (!batchable(factory, first)) return null;
  const approved = Boolean(first.approved_patch_id);
  const members = factory.mergeable(issues).filter((issue) => Boolean(issue.approved_patch_id) === approved && batchable(factory, issue));
  return members.length >= 2 && members[0] === first ? members.slice(0, size) : null;
}

// Starts one check of `members`, in order, on the lane. `bisect` carries the
// search when this is a shorter prefix of a batch that failed.
export async function startBatch(factory, members, bisect = null) {
  const ids = members.map((issue) => issue.id);
  const label = `check (batch of ${ids.length})`;
  const args = { ids: ids.join("\n"), patches: members.map((issue) => factory.handoff(issue, BATCH_DEF)).join("\n"), check_cmd: factory.check };
  const link = { stage: "check", lane: true, batch: ids, patches: members.map((issue) => issue.patch.id), label, ...(bisect ? { bisect } : {}) };
  const run = await factory.dispatch(BATCH_DEF, args, link);
  const at = new Date().toISOString();
  for (const issue of members) {
    delete issue.waiting;
    issue.runs.push({ run_id: run.run_id, def: BATCH_DEF, started_at: at, status: "running", label });
    factory.store.saveIssue(issue);
  }
  return run;
}

function duration(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  return total >= 60 ? `${Math.floor(total / 60)}m ${total % 60}s` : `${total}s`;
}

function activity(factory, note) {
  factory.store.logDispatch({ at: new Date().toISOString(), kind: "batch", by: "factory", note });
}

// Settles a batch run, whatever its status. Nothing about the patches
// changes unless the run finished and every patch is still as it was sent.
export async function settleBatchRun(factory, entry, run, status, text) {
  const search = entry.bisect ?? { ids: entry.batch, patches: entry.patches };
  const issues = search.ids.map((id) => factory.store.getIssue(id));
  for (const issue of issues) {
    const record = issue?.runs.find((item) => item.run_id === entry.run_id);
    if (!record) continue;
    record.status = status;
    factory.store.saveIssue(issue);
  }
  const checked = `a batch of ${entry.batch.length} (${entry.batch.join(", ")})`;
  const moved = issues.findIndex((issue, index) => !issue || issue.state !== "reviewed" || issue.patch?.id !== search.patches[index]);
  if (moved >= 0) return activity(factory, `stopped checking ${checked}: ${search.ids[moved]} changed meanwhile; the patches wait for the lane`);
  // Cut off by a restart: the patches are reviewed still and are taken again.
  if (status === "interrupted") return activity(factory, `checking ${checked} was interrupted; the patches wait for the lane`);
  let result = null;
  try {
    if (status === "succeeded") result = factory.parseResult(run);
  } catch (error) {
    text = error.message;
  }
  if (!result) {
    // A batch that cannot run is not retried on this head: each patch takes
    // the check alone until the next landing.
    factory.batchOff = factory.repo.head();
    return activity(factory, `could not check ${checked} (${status}): ${clip(text, 300) || "no details"}; each patch merges alone until the next landing`);
  }
  const applied = (result.applied ?? []).map((item) => item.id);
  for (const id of result.conflicts ?? []) {
    const issue = issues[search.ids.indexOf(id)];
    if (!issue) continue;
    issue.batch_conflict = issue.patch.id;
    factory.store.say(issue, "factory", "comment", `The patch conflicts with ${applied.join(", ") || "the patches before it"} in a batch, so it left the batch and takes the check alone.`);
    factory.store.saveIssue(issue);
  }
  const outcome = result.check === "passed" ? "passed" : result.check === "failed" ? `failed (${result.failure === "contract" ? "contract" : "check"})` : "not run";
  activity(factory, `checked a batch of ${applied.length} (${applied.join(", ") || "none applied"}) in ${duration(result.check_seconds)}: ${outcome}${result.conflicts?.length ? `; ${result.conflicts.join(", ")} conflicted and left the batch` : ""}`);
  const byId = (id) => issues[search.ids.indexOf(id)];
  if (!entry.bisect) {
    if (result.check === "passed") return settlePassed(factory, applied.map(byId), run, result.applied);
    if (result.check !== "failed") return;
    const failed = { output: result.output, failure: result.failure };
    if (applied.length === 1) return failMember(factory, byId(applied[0]), failed, []);
    return bisect(factory, { ids: applied, patches: applied.map((id) => byId(id).patch.id), lo: 0, hi: applied.length, failed, passed: null });
  }
  if (applied.join("\n") !== entry.batch.join("\n")) {
    return activity(factory, `stopped bisecting ${checked}: the replay no longer matches; the patches wait for the lane`);
  }
  const next = { ...entry.bisect };
  if (result.check === "passed") Object.assign(next, { lo: applied.length, passed: { run_id: run.run_id, applied: result.applied } });
  else Object.assign(next, { hi: applied.length, failed: { output: result.output, failure: result.failure } });
  return bisect(factory, next);
}

// One step of the search for the first patch that fails: prefix `lo`
// passed (0 is the head itself), prefix `hi` failed. When they are next to
// each other, patch `hi` is the one; otherwise the middle prefix is checked.
async function bisect(factory, search) {
  const issues = search.ids.map((id) => factory.store.getIssue(id));
  if (search.hi - search.lo === 1) {
    const culprit = issues[search.hi - 1];
    const parts = [`bisection found ${culprit.id} failing the ${search.failed.failure === "contract" ? "contract check" : "check"}`];
    if (search.lo) parts.push(`${search.ids.slice(0, search.lo).join(", ")} passed`);
    if (search.hi < search.ids.length) parts.push(`${search.ids.slice(search.hi).join(", ")} wait for the lane`);
    activity(factory, parts.join("; "));
    failMember(factory, culprit, search.failed, search.ids.slice(0, search.hi - 1));
    if (search.lo > 0) settlePassed(factory, issues.slice(0, search.lo), { run_id: search.passed.run_id }, search.passed.applied);
    return;
  }
  const middle = Math.floor((search.lo + search.hi) / 2);
  try {
    await startBatch(factory, issues.slice(0, middle), search);
  } catch (error) {
    activity(factory, `could not go on bisecting a batch of ${search.ids.length}: ${clip(error.message, 300)}; the patches wait for the lane`);
  }
}

// The checked tree passed: each patch is settled as the check settles
// one, with its replayed patch. Those approved while every patch before
// them is approved too land in batch order (nextToLand).
function settlePassed(factory, issues, run, applied) {
  let after = "";
  let chain = true;
  issues.forEach((issue, index) => {
    const replay = applied[index];
    try {
      factory.settleMerge(issue, { base_sha: replay.base_sha, check: "passed", conflicts: "none" }, run, `${issue.id}.patch`);
    } catch (error) {
      factory.failIssue(issue, "check", error.message);
    }
    delete issue.batch_conflict;
    // Still in this batch: waiting for agent review, for a person, or to
    // land. A patch sent back to build ends the chain; the ones after it
    // were checked on top of it and are not linked for landing.
    const holds = chain && ["built", "approved", "review"].includes(issue.state);
    if (holds) issue.patch.batch = { run_id: run.run_id, after, tree: replay.base_tree };
    if (holds) after = issue.id;
    else chain = false;
    issue.limit_retries = 0;
    issue.interruptions = 0;
    factory.store.saveIssue(issue);
  });
}

// A predecessor still in the batch: agent review, a person's review, or
// landing. `done` has landed. Anything else (sent back to build, rejected)
// has left, and the patches after it are checked again.
function holdsBatch(issue) {
  return ["built", "reviewing", "review", "approved", "landing", "merging"].includes(issue.state);
}

// A patch that fails the check in a batch goes back to build with the
// output, approved or not: a failing check is an agent's to fix. Within
// max_review_fixes, like a reviewer's reject; after that you decide.
function failMember(factory, issue, failed, before) {
  const output = clip(String(failed.output ?? "").trim(), 6000) || "(no output)";
  const what = failed.failure === "contract"
    ? `The patch changes a def the running factory calls, so landing would refuse it.\n${output}\nNever remove a required def or change its parameters: add a new optional def instead, or make the change in two steps.`
    : `The check command fails once this patch is replayed on the current commit${before.length ? ` after ${before.join(", ")}` : ""}, checked in a batch. The last lines of its output:\n\n${output}`;
  issue.approved_patch_id = "";
  issue.approved_change_id = "";
  const fixes = issue.review_fixes ?? 0;
  const limit = factory.policy.max_review_fixes;
  if (fixes >= limit) {
    factory.needsAttention(issue, "reviewed", what, "the check fails on this patch in a batch");
    return;
  }
  issue.review_fixes = fixes + 1;
  issue.feedback = what;
  issue.fresh = false;
  factory.store.say(issue, "factory", "check failed", what);
  factory.store.transition(issue, "ready", "factory", `${failed.failure === "contract" ? "the patch breaks the contract" : "the check fails on this patch"} in a batch; sent back to build (round ${issue.review_fixes} of ${limit})`);
}

// The approved issue the lane lands next: one on the clone's head, else a
// batch member whose predecessor landed, when the head has the tree it was
// checked on (its base is the batch's scratch commit, so the base moves to
// the head: the result is exactly the checked tree). A member whose
// predecessor still waits to land waits too. Returns { land } or, for an
// approved patch whose base moved, { stale }; null when none is approved.
export function nextToLand(factory, issues) {
  const approved = issues.filter((issue) => issue.state === "approved");
  if (approved.length === 0) return null;
  const head = factory.repo.head();
  const onHead = approved.find((issue) => issue.patch.base_sha === head);
  if (onHead) return { land: onHead };
  for (const issue of approved) {
    const link = issue.patch.batch;
    const pred = link?.after ? issues.find((other) => other.id === link.after) : null;
    // Still being reviewed, or waiting for a person: this patch waits. It
    // is not a base move, and it is not sent back to the check.
    if (pred && holdsBatch(pred)) continue;
    if (pred && pred.state !== "done") return { stale: issue };
    if (link?.tree && factory.repo.treeOf(head) === link.tree) {
      issue.patch.base_sha = head;
      factory.store.saveIssue(issue);
      return { land: issue };
    }
    return { stale: issue };
  }
  return null;
}
