// Settling Integrate: landing what it integrated, and where each patch of
// the batch goes next.
//
// The integrate def runs where the clone is read-only, so it lands through
// a bundle: the host checks the clone is still at the commit Integrate
// replayed onto, fetches the bundle, checks that it holds exactly the
// commits the def returned and that each is the change that was approved
// (compareReplay), and fast-forwards. A clone that moved meanwhile lands
// nothing, and the batch is integrated again. Then:
//
// - each landed issue is done with its commit; one that changes the
//   workflows is validated on the host first (validate_landed), which rolls
//   the clone back when they would not load;
// - failed (the tests or the contract) and unresolved (recover could not
//   resolve its conflict): failed_id goes back to Build with the output; a
//   submitted patch waits for you instead;
// - interrupted: the check was killed by a signal; the batch goes back to
//   approved, each patch alone, with no fix round (a few times at most);
// - changed: resolving a conflict changed a patch's own lines, so it goes
//   back to the agent review with the replayed patch as its new patch;
// - the rest stay approved for the next round.
//
// After a landing, every approved or in-review patch that no longer applies
// to the new head gets a note (noteConflicts). Nothing else happens: the
// next Integrate resolves it.

import { rmSync } from "node:fs";
import { join } from "node:path";

import { cancelCaller, cancelledBy, cancelledByPerson } from "../core/cancel.mjs";
import { limitKeyChanges, takeKeyChanges } from "../core/key-changes.mjs";
import { compareReplay, inspectPatch } from "../core/patch.mjs";
import { clip } from "../core/text.mjs";
import { INTEGRATE_DEF } from "./integrate.mjs";
import { runKey } from "./run-dir.mjs";

// Kills of the check in a row, per patch, before Integrate gives up.
const MAX_CHECK_KILLS = 3;
const SERVICE_EXITED = /service process exited/i;
// What git format-patch writes, as the flows write a patch.
const FORM = ["-c", "format.signature=", "-c", "format.signatureFile=", "-c", "diff.noprefix=false", "-c", "diff.mnemonicPrefix=false",
  "format-patch", "--no-signature", "--no-notes", "--no-cover-letter", "--no-attach", "--no-add-header", "--no-base", "--src-prefix=a/", "--dst-prefix=b/", "--stdout"];
export const CONFLICT_NOTE = "This patch conflicts with main now; Integrate will resolve it.";

const git = (factory, ...args) => factory.repo.git(factory.config.cloneDir, ...args);

async function activity(factory, note) {
  await factory.store.logDispatch({ at: new Date().toISOString(), kind: "integrate", by: "factory", note });
}

async function back(factory, issue, note) {
  await factory.store.transition(issue, "approved", "factory", note);
}

// Fast-forwards the clone to the commits Integrate returned, as far as each
// is the change that was approved. Returns { moved } when the clone is no
// longer at the commit Integrate replayed onto, else { landed: [{ issue,
// commit }], held: { issue, text } | null }. Throws when the result cannot
// be trusted.
export function landCommits(factory, entry, run, result, live) {
  const base = entry.base_sha;
  if (String(result.base_sha ?? "") !== base) throw new Error(`Integrate replayed onto ${String(result.base_sha).slice(0, 12) || "nothing"}, not the clone's ${base.slice(0, 12)}`);
  const commits = Array.isArray(result.commits) ? result.commits : [];
  commits.forEach((item, index) => {
    if (item?.id !== live[index]?.id || !/^[0-9a-f]{40,64}$/.test(String(item.commit))) throw new Error(`the commits Integrate returned are not the batch's patches in order (at ${index + 1}: ${item?.id ?? "?"})`);
  });
  if (commits.length === 0) return { landed: [], held: null };
  if (factory.repo.head() !== base) return { moved: true };
  if (git(factory, "status", "--porcelain", "--untracked-files=no") !== "") throw new Error("the factory's clone has uncommitted changes");
  const found = factory.runs.artifactFile(runKey(factory, run.run_id, run), String(result.bundle || "landed.bundle"));
  if (!found) throw new Error("the run finished without writing its landed.bundle artifact");
  git(factory, "bundle", "verify", "--quiet", found.file);
  git(factory, "fetch", "--quiet", "--no-tags", found.file, "refs/heads/landed");
  const tip = git(factory, "rev-parse", "FETCH_HEAD");
  const chain = git(factory, "rev-list", "--reverse", "--topo-order", `${base}..${tip}`).split("\n").filter(Boolean);
  if (chain.join(" ") !== commits.map((item) => item.commit).join(" ")) throw new Error("the bundle does not hold exactly the commits Integrate returned, one after another on the clone's head");
  let keep = 0;
  let held = null;
  for (const [index, item] of commits.entries()) {
    const issue = live[index];
    // Untrimmed: trimming cuts the blank line after a final binary block.
    const text = factory.repo.gitText(factory.config.cloneDir, ...FORM, "-1", item.commit);
    const approved = { id: issue.approved_patch_id || issue.patch.id, change: issue.approved_change_id || issue.patch.change_id || "" };
    if (compareReplay(approved, inspectPatch(text)) === "changed") {
      held = { issue, text };
      break;
    }
    keep += 1;
  }
  if (keep > 0) git(factory, "merge", "--quiet", "--ff-only", commits[keep - 1].commit);
  return { landed: commits.slice(0, keep).map((item, index) => ({ issue: live[index], commit: item.commit })), held };
}

// How far back finishLanded looks for an issue's landed commit.
const LANDED_WINDOW = 50;
// The state Integrate holds its batch in (STAGES.check.during in stages.mjs).
const MERGING = "merging";

// An issue left merging with no run: its Integrate may have fast-forwarded
// the clone before the write that marks it done failed (a lost database
// connection, a kill). Integrating it again would replay a patch already in
// the clone and send a landed issue to Needs attention. So the clone's last
// commits are read for its approved change first, skipping any another done
// issue landed as; when found, the landing is finished, not redone. A patch
// that changes the workflows is left alone: its landing is validated on the
// host first. Returns whether it finished the landing.
export async function finishLanded(factory, issue) {
  if (issue.state !== MERGING || factory.changesWorkflows(issue)) return false;
  const approved = { id: issue.approved_patch_id || issue.patch?.id || "", change: issue.approved_change_id || issue.patch?.change_id || "" };
  if (!approved.id) return false;
  const taken = new Set(factory.store.listIssues().filter((other) => other.id !== issue.id && other.commit).map((other) => other.commit));
  let found = "";
  try {
    for (const commit of git(factory, "rev-list", "-n", String(LANDED_WINDOW), "--no-merges", "HEAD").split("\n").filter(Boolean)) {
      if (taken.has(commit)) continue;
      if (compareReplay(approved, inspectPatch(factory.repo.gitText(factory.config.cloneDir, ...FORM, "-1", commit))) !== "changed") {
        found = commit;
        break;
      }
    }
  } catch (error) {
    factory.log(`could not look for ${issue.id} in the clone: ${error.message}`);
    return false;
  }
  if (!found) return false;
  dropHandoff(factory, issue);
  await factory.store.update(issue, (draft, op) => {
    draft.commit = found;
    draft.landed_at = new Date().toISOString();
    draft.limit_retries = 0;
    draft.interruptions = 0;
    op.transition("done", "factory", `landed as ${found.slice(0, 10)} on ${factory.baseBranch} in the factory's clone; its Integrate's result was not recorded, and the commit was found in the clone`);
  }, { expect: { state: MERGING } });
  factory.refreshLanded?.();
  await factory.afterLanding?.(factory.store.getIssue(issue.id));
  return true;
}

export const DESIGN_NOTE = "design pixel test skipped (no Chrome); docs/design/design.png not verified";
const DESIGN_FILES = /^(web\/styles\.css|web\/design-preview\.[^/]+|docs\/design\/.+)$/;

// The pixel test skipped, and this issue changes a design file: say so on the
// issue and in the log. It does not block the landing.
async function noteDesignSkipped(factory, issue) {
  if (!(issue.patch?.paths ?? []).some((path) => DESIGN_FILES.test(path))) return false;
  await factory.store.say(issue, "factory", "comment", DESIGN_NOTE);
  return true;
}

function dropHandoff(factory, issue) {
  for (const name of [`${issue.id}.patch`, `${issue.id}.integrate.patch`, `${issue.id}.plan.md`]) rmSync(join(factory.config.handoffDir, name), { force: true });
}

// A landed issue is done, unless it changes the workflows: then the host
// validates them first (validate_landed), and rolls the clone back when
// they would not load.
async function landed(factory, issue, commit, base) {
  factory.repo?.invalidate?.();
  issue.limit_retries = 0;
  issue.interruptions = 0;
  delete issue.conflict_note;
  dropHandoff(factory, issue);
  if (factory.changesWorkflows(issue) && factory.serves("validate_landed")) {
    issue.landing = { base_sha: base, commit };
    await factory.store.transition(issue, "approved", "factory", `integrated as ${commit.slice(0, 10)}; the host validates the workflows it changes`);
    try {
      await factory.startStage("land", issue);
      return;
    } catch (error) {
      // startStage put it back in approved; the clone goes back too.
      git(factory, "reset", "--quiet", "--hard", base);
      delete issue.landing;
      await factory.store.say(issue, "factory", "comment", `The workflows this patch changes could not be validated (${clip(error.message, 300)}), so its landing was undone. It waits for Integrate.`);
      return;
    }
  }
  issue.commit = commit;
  issue.landed_at = new Date().toISOString();
  if (factory.changesWorkflows(issue)) factory.flowsChanged = true;
  await factory.store.transition(issue, "done", "factory", `landed as ${commit.slice(0, 10)} on ${factory.baseBranch} in the factory's clone`);
  await factory.afterLanding?.(issue);
}

// Resolving a conflict changed the patch's own lines: what was approved is
// no longer what would land. The replayed patch goes to the agent review.
async function toReview(factory, issue, run, artifact, base, why) {
  const tests = issue.patch?.check ?? "";
  await factory.takePatch(issue, run, { base_sha: base, check: tests }, "merged", artifact);
  issue.key_changes = takeKeyChanges(issue.key_changes, {}, await factory.store.readPatch(issue.id) ?? "", "patch");
  issue.review = null;
  issue.quality = null;
  issue.merge = null;
  issue.approved_patch_id = "";
  issue.approved_change_id = "";
  await factory.store.say(issue, "factory", "comment", why);
  await factory.store.transition(issue, "built", "factory", "the patch changed while it was replayed onto the newest commit; reviewing it again");
}

const CHANGED = "Integrate had to resolve a conflict, and resolving it changed this patch's own added or removed lines, not only the code around them. What was approved is no longer what would land, so the replayed patch is the new patch and goes back to the agent review.";

// The tests or the contract failed with this patch, or its conflict could
// not be resolved: back to Build with the output, within max_review_fixes.
// No agent rewrites a submitted patch unless you send it to build.
async function failMember(factory, issue, kind, output, before) {
  const text = clip(String(output ?? "").trim(), 6000) || "(no output)";
  const after = before.length ? ` after ${before.join(", ")}` : "";
  const what = kind === "unresolved"
    ? `Integrate could not resolve this patch's conflict with the newest commit${after}:\n\n${text}`
    : `Integrate replayed this patch on the newest commit${after}, and it fails there:\n\n${text}`;
  const short = kind === "unresolved" ? "its conflict could not be resolved" : "the tests fail on this patch";
  issue.approved_patch_id = "";
  issue.approved_change_id = "";
  if (issue.type === "patch") {
    await factory.needsAttention(issue, "approved", `${what}\n\nSend to build has an agent fix it, keeping the submitted patch; Retry integrates it again.`, `${short} in Integrate`);
    return;
  }
  const fixes = issue.review_fixes ?? 0;
  const limit = factory.policy.max_review_fixes;
  if (fixes >= limit) {
    await factory.needsAttention(issue, "approved", what, `${short} in Integrate`);
    return;
  }
  issue.review_fixes = fixes + 1;
  issue.feedback = what;
  issue.fresh = false;
  await factory.store.say(issue, "factory", kind === "unresolved" ? "conflict unresolved" : "check failed", what);
  await factory.store.transition(issue, "ready", "factory", `${short} in Integrate; sent back to build (round ${issue.review_fixes} of ${limit})`);
}

// Settles an Integrate run, whatever its status.
export async function settleIntegrateRun(factory, entry, run, status, text) {
  // Each member is settled on a draft of it (store.draft): its writes go
  // through update, which refuses a draft the issue moved past.
  const members = entry.batch.map((id) => factory.store.draft(id));
  for (const issue of members) {
    const record = issue?.runs.find((item) => item.run_id === entry.run_id);
    if (!record) continue;
    record.status = status;
    await factory.store.update(issue);
  }
  // A batch check from before Integrate: its issues were moved on start.
  if (entry.def !== INTEGRATE_DEF) return;
  // The members still as they were sent, up to the first that changed.
  const live = [];
  for (const [index, issue] of members.entries()) {
    if (!issue || issue.state !== "merging" || issue.patch?.id !== entry.patches[index]) break;
    live.push(issue);
  }
  const waiting = () => members.filter((issue) => issue?.state === "merging");
  const what = entry.batch.length > 1 ? `a batch of ${entry.batch.length} (${entry.batch.join(", ")})` : entry.batch[0];
  if (cancelledByPerson(entry) && status !== "succeeded") {
    for (const issue of waiting()) await factory.needsAttention(issue, "approved", "You cancelled this integrate. Retry to integrate it again, or reject it.", "integrate cancelled by you");
    return;
  }
  if (cancelCaller(entry) === "budget" && status !== "succeeded") return factory.integrateOverBudget(waiting(), what, cancelledBy(entry)?.reason);
  if (cancelCaller(entry) === "doctor" && status !== "succeeded") {
    for (const issue of waiting()) await factory.afterDoctor(issue, entry);
    return;
  }
  if (status === "cancelled" && factory.cutOffByFactory(entry)) {
    for (const issue of waiting()) await factory.requeueInterrupted(issue, "check", text);
    return;
  }
  if (!run || status === "interrupted" || (status !== "succeeded" && SERVICE_EXITED.test(text)) || factory.cutOffByShutdown(status, text)) {
    for (const issue of waiting()) await factory.requeueInterrupted(issue, "check", text);
    return;
  }
  let result = null;
  try {
    if (status === "succeeded") result = factory.parseResult(run);
  } catch (error) {
    text = error.message;
  }
  if (!result) {
    if (waiting().length === 1) return factory.failIssue(waiting()[0], "check", text || `run ${status}`);
    factory.batchOff = factory.repo.head();
    for (const issue of waiting()) await back(factory, issue, `integrating ${what} did not finish (${status}); each patch integrates alone until the next landing`);
    return activity(factory, `could not integrate ${what} (${status}): ${clip(text, 300) || "no details"}; each patch integrates alone until the next landing`);
  }
  if (result.status === "interrupted") return checkInterrupted(factory, waiting(), what, result.output);
  let landing;
  try {
    landing = landCommits(factory, entry, run, result, live);
  } catch (error) {
    for (const issue of waiting()) await factory.needsAttention(issue, "approved", `Integrate's result could not be landed: ${error.message}`, "integrate could not land");
    return activity(factory, `could not land ${what}: ${clip(error.message, 300)}`);
  }
  if (landing.moved) {
    for (const issue of waiting()) await back(factory, issue, "the clone moved while integrating, so nothing landed; integrating again");
    return activity(factory, `nothing of ${what} landed: the clone moved while it was integrated; it is integrated again`);
  }
  const done = landing.landed.map((item) => item.issue.id);
  for (const item of landing.landed) await landed(factory, item.issue, item.commit, entry.base_sha);
  const unseen = [];
  if (result.design_skipped === true) {
    for (const item of landing.landed) if (await noteDesignSkipped(factory, item.issue)) unseen.push(item.issue.id);
  }
  const tip = landing.landed.at(-1)?.commit ?? entry.base_sha;
  const sent = [];
  if (landing.held) {
    await holdText(factory, landing.held.issue, run, landing.held.text, tip);
    sent.push(landing.held.issue.id);
  }
  for (const item of Array.isArray(result.changed) ? result.changed : []) {
    const issue = live.find((member) => member.id === item?.id);
    if (!issue || issue.state !== "merging") continue;
    try {
      await toReview(factory, issue, run, String(item.patch), tip, CHANGED);
      sent.push(issue.id);
    } catch (error) {
      await factory.needsAttention(issue, "approved", `Integrate held this patch back because resolving its conflict changed its own lines, but the replayed patch could not be read: ${error.message}`, "integrate held the patch back");
    }
  }
  const failed = ["failed", "unresolved"].includes(result.status) ? live.find((member) => member.id === result.failed_id) : null;
  if (failed?.state === "merging") await failMember(factory, failed, result.status, result.output, done);
  for (const issue of waiting()) await back(factory, issue, "not landed in this round; it waits for the next Integrate");
  const parts = [`landed ${done.length ? done.join(", ") : "nothing"}`];
  if (failed) parts.push(`${failed.id} ${result.status === "unresolved" ? "has a conflict recover could not resolve" : "fails the tests"}`);
  if (sent.length) parts.push(`${sent.join(", ")} went back to review: resolving a conflict changed its own lines`);
  if (unseen.length) parts.push(`${DESIGN_NOTE} (${unseen.join(", ")})`);
  await activity(factory, `integrated ${what}: ${parts.join("; ")}`);
  if (done.length) {
    factory.batchOff = null;
    factory.refreshLanded?.();
    await noteConflicts(factory);
  }
}

// The full check was killed by a signal: that says nothing about the
// patches. They go back to approved, each alone next time, and no fix round
// is used. A check that keeps being killed stops with a clear message.
async function checkInterrupted(factory, issues, what, output) {
  const text = clip(String(output ?? "").trim(), 6000);
  const signal = /killed by (\w+)/.exec(text)?.[1] ?? "a signal";
  factory.batchOff = factory.repo.head();
  const stopped = [];
  for (const issue of issues) {
    const count = issue.interruptions ?? 0;
    if (count >= MAX_CHECK_KILLS) {
      stopped.push(issue.id);
      await factory.needsAttention(issue, "approved", `The check was killed by ${signal} ${MAX_CHECK_KILLS} times in a row, so Integrate stopped retrying. The patch itself was not blamed. Find what stops the check, then Retry.\n\n${text}`, "the check keeps being killed");
      continue;
    }
    issue.interruptions = count + 1;
    await back(factory, issue, `the check was killed by ${signal}, not by a failing test; integrating again, each patch alone`);
  }
  await activity(factory, `the check of ${what} was killed by ${signal}; ${issues.length > stopped.length ? "it is integrated again, each patch alone" : "retries stopped"}${stopped.length ? `; stopped for ${stopped.join(", ")} after ${MAX_CHECK_KILLS} kills in a row` : ""}`);
}

// The server's own check found a landed commit that is not the approved
// change: it did not land, and goes back to the agent review as replayed.
async function holdText(factory, issue, run, text, base) {
  await factory.store.savePatch(issue.id, text);
  const facts = inspectPatch(text);
  issue.patch = { ...issue.patch, stage: "merged", base_sha: base, files: facts.paths.length, insertions: facts.insertions, deletions: facts.deletions, paths: facts.paths.slice(0, 200), id: facts.id, change_id: facts.change, run_id: run.run_id };
  issue.key_changes = takeKeyChanges(issue.key_changes, {}, text, "patch");
  issue.review = null;
  issue.quality = null;
  issue.merge = null;
  issue.approved_patch_id = "";
  issue.approved_change_id = "";
  await factory.store.say(issue, "factory", "comment", CHANGED);
  await factory.store.transition(issue, "built", "factory", "the patch changed while it was replayed onto the newest commit; reviewing it again");
}

// After a landing: a non-blocking note on each patch waiting for review or
// for Integrate that no longer applies to the new head. Said once per
// patch; nothing else changes.
export async function noteConflicts(factory) {
  for (const issue of factory.store.listIssues()) {
    if (!["built", "reviewing", "review", "approved"].includes(issue.state) || !issue.patch?.id) continue;
    const text = await factory.store.readPatch(issue.id);
    if (text === null) continue;
    const clean = issue.patch.base_sha === factory.repo.head() || factory.repo.replaysCleanly(text);
    if (clean) {
      if (issue.conflict_note) {
        await factory.store.update(issue, (draft) => {
          delete draft.conflict_note;
        });
      }
      continue;
    }
    if (issue.conflict_note === issue.patch.id) continue;
    await factory.store.update(issue, (draft, op) => {
      draft.conflict_note = draft.patch.id;
      op.say("factory", "comment", CONFLICT_NOTE);
    });
  }
}

// The issue's key-change excerpts as the issue page shows them: within the
// line limits, also for a list stored before them (key-changes.mjs).
export function shownKeyChanges(factory, issue) {
  return limitKeyChanges(issue.key_changes);
}
