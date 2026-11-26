// Settling: what happens when a run finishes. Each stage's result is read,
// checked, and turned into the issue's next state. This is where the rules
// about .jaiph are; whether a patch may merge without a human is decided in
// gates.mjs, and where the scores and the reviewer send an issue back in
// verdicts.mjs.

import { rmSync } from "node:fs";
import { join } from "node:path";

import { PATCH_MAX_BYTES, PATCH_SHOW_LIMIT, compareReplay, filesMoved, forbiddenForFlows, forbiddenForChange, inspectPatch, patchFileSizes, workflowPaths } from "../core/patch.mjs";
import { clip, megabytes } from "../core/text.mjs";
import { AUDIT_DEFS } from "./audits.mjs";
import { isImportDef } from "./imports.mjs";
import { isShipDef, noteRunDir, runKey } from "./run-dir.mjs";
import { STAGES, stageLabel } from "./stages.mjs";

// Where init puts the workflows; the "flows" setting can move them.
export const DEFAULT_FLOWS = ".jaiph/factory/flows";

const MAX_INTERRUPTIONS = 3;
// What the worker reports for a run whose service process died with it.
const SERVICE_EXITED = /service process exited/i;
const USAGE_LIMIT = /usage limit|session limit|rate.?limit|limit reached|hit your [a-z ]*limit|out of (extra )?usage|quota exceeded|credit balance is too low/i;

export function needsAttention(factory, issue, from, message, note) {
  issue.error = clip(message, 6000);
  issue.failed_from = from;
  issue.after_closed = "";
  factory.store.transition(issue, "attention", "factory", note);
}

// A run cut off by a restart of the factory or its worker (gone, marked
// interrupted, or failed with the service-exited text) failed through no
// fault of its own. Triage, build, agent review and merge redo their work from
// scratch, so they go back in line, a few times at most in a row. Landing
// waits for a human: it may have committed before it was cut off.
export function requeueInterrupted(factory, issue, stage, message) {
  const count = issue.interruptions ?? 0;
  if (stage === "land" || count >= MAX_INTERRUPTIONS) {
    factory.failIssue(issue, stage, message);
    return;
  }
  issue.interruptions = count + 1;
  factory.store.transition(issue, STAGES[stage].from, "factory", `${stageLabel(stage)} was interrupted by a restart; back in line`);
}

export function failIssue(factory, issue, stage, message) {
  const { from } = STAGES[stage];
  if (stage !== "land" && USAGE_LIMIT.test(message) && issue.limit_retries < 3) {
    // Not the issue's fault. Put it back in line and read capacity again
    // before anything else starts, so the workflows can pick an agent with
    // room.
    issue.limit_retries += 1;
    factory.capacityExhausted(`${stage} of ${issue.id} stopped on a usage limit; reading capacity again`);
    factory.store.transition(issue, from, "factory", `${stage} stopped on a usage limit; back in line`);
    return;
  }
  factory.needsAttention(issue, from, message, `${stageLabel(stage)} failed`);
}

// Reads the patch a run produced and snapshots it into the ledger. The
// runs directory is writable by later agent runs; the ledger is not. The directory is
// the one the worker reported (`run.key`, from the active entry), else the dispatched
// run by its id (run-dir.mjs). A batch check writes one patch per issue (`artifact`, <id>.patch).
export function takePatch(factory, issue, run, result, stage, artifact = "changes.patch") {
  const key = runKey(factory, run.run_id, run);
  const found = key ? factory.runs.artifactFile(key, artifact) : null;
  if (!found) throw new Error(`the run finished without writing its ${artifact} artifact`);
  if (found.size > PATCH_MAX_BYTES) {
    throw new Error(`the patch is ${megabytes(found.size)}, over the ${megabytes(PATCH_MAX_BYTES)} the factory accepts. Download it from the run's artifacts to see what made it so large.`);
  }
  // A submitted patch keeps the authorship the factory gave it (submit.mjs).
  const text = factory.authoredPatch(issue, factory.runs.readArtifact(key, artifact, PATCH_MAX_BYTES), stage, String(result.base_sha ?? ""));
  const facts = inspectPatch(text);
  if (facts.paths.length === 0 && !facts.malformed) throw new Error("the run produced a patch that changes no file");
  factory.store.savePatch(issue.id, text);
  issue.patch = {
    stage,
    base_sha: String(result.base_sha ?? ""),
    files: facts.paths.length,
    insertions: facts.insertions,
    deletions: facts.deletions,
    paths: facts.paths.slice(0, 200),
    check: String(result.check ?? ""),
    id: facts.id,
    change_id: facts.change,
    run_id: run.run_id,
    // Too large to show by default: the page says so and offers it anyway.
    oversize: found.size > PATCH_SHOW_LIMIT
      ? { bytes: found.size, limit: PATCH_SHOW_LIMIT, largest: patchFileSizes(text).slice(0, 3) }
      : null,
  };
  return facts;
}

// A patch that is not one git would write may change more than the paths
// read from it, so it is refused. Returns true when it was.
export function refusesMalformed(factory, issue, facts, stage) {
  if (!facts.malformed) return false;
  factory.needsAttention(
    issue,
    "ready",
    `The patch is not one git writes, so git am could apply changes the checks never read: ${facts.malformed}. Retry builds it again.`,
    `patch refused after ${stage}: it is malformed`,
  );
  return true;
}

// The rule that keeps agents out of the factory's own workflows, and a
// workflow edit out of the project. Returns true when the patch broke it.
export function refusesPaths(factory, issue, facts, stage) {
  if (factory.refusesMalformed(issue, facts, stage)) return true;
  const flows = issue.type === "flows";
  const flowsRel = factory.config?.flowsRel ?? DEFAULT_FLOWS;
  const bad = flows ? forbiddenForFlows(facts.paths, flowsRel) : forbiddenForChange(facts.paths);
  if (bad.length === 0) return false;
  factory.needsAttention(
    issue,
    "ready",
    `${flows
      ? `A workflow edit may only change files under .jaiph/ and ${flowsRel}/ (and not the run journal or the ledger).`
      : "An issue may not change anything under .jaiph/: those are the factory's own workflows. Use \"Edit with a prompt\" on the Flows page for that."}\n\nThe patch touches:\n${bad.slice(0, 30).map((path) => `- ${path}`).join("\n")}`,
    `patch refused after ${stage}: it touches ${flows ? "files outside .jaiph" : ".jaiph"}`,
  );
  return true;
}

export function settleBuild(factory, issue, result, run) {
  if (issue.type === "sync") return factory.settleConflictBuild(issue, result, run);
  const facts = factory.takePatch(issue, run, result, "built");
  issue.feedback = "";
  issue.fresh = false;
  issue.review = null;
  issue.merge = null;
  issue.approved_patch_id = "";
  issue.approved_change_id = "";
  factory.scoreBuild(issue, result);
  if (factory.refusesPaths(issue, facts, "build")) return;
  if (factory.askAfterBuild(issue)) return;
  const score = issue.confidence ? `; confidence ${issue.confidence.score ?? "not scored"}` : "";
  factory.store.transition(issue, "built", "agent", `patch ready: ${facts.paths.length} file(s), +${facts.insertions} −${facts.deletions}; check ${result.check}${score}`);
}

// The files the reviewing agent marked as key, for display only: at most 5,
// each a path the patch really changes, with a short note. Anything else
// the agent returned is dropped.
export function reviewHighlights(raw, paths) {
  let list = raw;
  if (typeof raw === "string") {
    try {
      list = JSON.parse(raw || "[]");
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];
  const changed = new Set(paths);
  const seen = new Set();
  const out = [];
  for (const entry of list) {
    if (out.length === 5) break;
    if (!entry || typeof entry !== "object" || typeof entry.path !== "string" || typeof (entry.note ?? "") !== "string") continue;
    if (!changed.has(entry.path) || seen.has(entry.path)) continue;
    seen.add(entry.path);
    const note = (entry.note ?? "").replace(/\s+/g, " ").trim();
    out.push({ path: entry.path, note: note.length > 300 ? `${note.slice(0, 299)}…` : note });
  }
  return out;
}

function reviewFrom(result, paths, run) {
  return {
    recommendation: String(result.recommendation ?? "unsure"),
    verdict_reason: String(result.verdict_reason ?? "").trim(),
    summary: String(result.summary ?? ""),
    notes: String(result.notes ?? ""),
    conflicts: String(result.conflicts ?? "none"),
    highlights: reviewHighlights(result.highlights, paths),
    run_id: run.run_id,
  };
}

// The agent review, run on the commit the patch was built on, outside the
// merge lane. The patch itself is unchanged; the merge step replays it.
export function settleReview(factory, issue, result, run) {
  issue.review = reviewFrom(result, issue.patch?.paths ?? [], run);
  factory.scoreReview(issue, result);
  if (factory.sendBack(issue)) return;
  const score = issue.quality ? `, quality ${issue.quality.score ?? "not scored"}` : "";
  factory.store.transition(issue, "reviewed", "agent", `agent recommends "${issue.review.recommendation}"${score}; waiting for the check`);
}

// The files a replay changed only around the hunks, for the history: those
// whose part differs from the patch it replaced, at most five named.
function contextFiles(earlierText, facts) {
  const moved = earlierText === null ? [] : filesMoved(inspectPatch(earlierText), facts);
  const files = moved.length ? moved : facts.paths;
  return `${files.slice(0, 5).join(", ")}${files.length > 5 ? ` and ${files.length - 5} more` : ""}`;
}

// `artifact` names the patch in the run's artifacts: a batch check writes
// one per issue (batch.mjs), and each is settled here like a merge.
export function settleMerge(factory, issue, result, run, artifact = "changes.patch") {
  const approved = { id: issue.approved_patch_id, change: issue.approved_change_id ?? "" };
  // Read before takePatch replaces it: the history names the files moved.
  const earlierText = approved.id ? factory.store.readPatch(issue.id) : null;
  const earlier = issue.review;
  const facts = factory.takePatch(issue, run, result, "merged", artifact);
  const conflicts = String(result.conflicts ?? "none");
  // A clean replay that passes the check keeps the earlier review. When the
  // replay needed an agent, or the check fails, the merge step's verdict is
  // the one that counts.
  const kept = earlier && conflicts === "none" && issue.patch.check === "passed";
  issue.review = kept ? { ...earlier, conflicts, highlights: reviewHighlights(earlier.highlights, facts.paths) } : reviewFrom(result, facts.paths, run);
  if (!kept) factory.scoreReview(issue, result);
  if (factory.refusesPaths(issue, facts, "merge")) return;

  if (issue.type === "patch" && issue.patch.check !== "passed") {
    // No agent rewrites a submitted patch unless you send it to build.
    issue.approved_patch_id = "";
    issue.approved_change_id = "";
    factory.needsAttention(issue, "reviewed",
      `The check command ${issue.patch.check || "did not run"} once the submitted patch was replayed on ${String(issue.patch.base_sha).slice(0, 12) || "the current commit"}. See the check output in the merge run's log. Send to build has an agent fix it, keeping the submitted patch; Retry runs the merge step again.`,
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

// Whether a landed patch changes the served workflows: a workflow edit, or a
// change whose patch touches the workflows directory. Landing it validates
// the workflows and rolls back when they break; the worker then restarts.
export function changesWorkflows(factory, issue) {
  return issue.type === "flows" || issue.type === "sync" || workflowPaths(issue.patch?.paths ?? [], factory.config?.flowsRel ?? DEFAULT_FLOWS).length > 0;
}

export function settleLand(factory, issue, result) {
  issue.commit = String(result.commit ?? "");
  issue.landed_at = new Date().toISOString();
  rmSync(join(factory.config.handoffDir, `${issue.id}.patch`), { force: true });
  if (factory.changesWorkflows(issue)) factory.flowsChanged = true;
  if (issue.type === "sync") {
    // The clone now has your commit: syncing goes on as usual.
    factory.store.state.sync = null;
    factory.store.saveState();
  }
  factory.store.transition(issue, "done", "factory", `landed as ${issue.commit.slice(0, 10)} on ${factory.baseBranch} in the factory's clone`);
  // The landed snapshot moves only after the commit is complete, so a
  // sibling never reads the clone mid-landing.
  factory.refreshLanded?.();
}

// The worker answered nothing useful: the call timed out, the connection
// failed, or it is not running. The run stays active. One of these does not
// fail the tick (the loop in index.mjs goes on to the next run).
const NOT_RUNNING = /^(?:agent worker \(container\)|host worker|worker) is not running$/;

function workerSilent(error) {
  const message = String(error?.message ?? "");
  if (error?.timeout || error?.name === "TimeoutError" || error?.cause?.name === "TimeoutError") return true;
  if (error?.name === "TypeError" && message === "fetch failed") return true;
  return NOT_RUNNING.test(message);
}

export async function settle(factory, entry) {
  const worker = factory.workers.byRun(entry);
  let run;
  try {
    run = await worker.getRun(entry.run_id);
  } catch (error) {
    if (!workerSilent(error)) throw error;
    factory.log(`${worker.label} did not answer for ${entry.run_id}: ${error.message}`);
    return;
  }
  noteRunDir(factory, entry, run);
  if (run && run.status === "running") return;
  // A run the doctor is treating ends with its finding (doctor.mjs).
  if (entry.doctor_run && factory.store.state.active.some((item) => item.run_id === entry.doctor_run)) return;
  factory.store.removeActive(entry.run_id);
  if (run) run.key = entry.key ?? null;
  const status = run ? run.status : "interrupted";
  const text = run ? run.result_text : "The worker no longer knows this run. It was probably restarted mid-run.";

  if (entry.def === "revert") return factory.settleRevert(entry, run, status, text);
  if (isShipDef(entry.def)) return factory.settleShip(entry, run, status, text);
  // A rebase keeps its issue reviewed; it has no state of its own (freshen.mjs).
  if (entry.stage === "rebase") return factory.settleRebaseRun(entry, run, status, text);
  // So does a batch check, for every issue in it (batch.mjs).
  if (entry.batch) return factory.settleBatchRun(entry, run, status, text);
  if (entry.issue) {
    const issue = factory.store.getIssue(entry.issue);
    if (!issue || issue.state !== STAGES[entry.stage].during) return;
    const record = issue.runs.find((item) => item.run_id === entry.run_id);
    if (record) record.status = status;
    if (entry.cancelled_by === "human" && status !== "succeeded") {
      // Your cancel is not a failure: say so, and how to go on.
      const label = stageLabel(entry.stage);
      factory.needsAttention(issue, STAGES[entry.stage].from,
        `You cancelled this ${label}. Add a note to send the issue back to triage with it, or retry to run the ${label} again.`,
        `${label} cancelled by you`);
      return;
    }
    if (entry.cancelled_by === "doctor" && status !== "succeeded") return factory.afterDoctor(issue, entry);
    // The text is only trusted on a failed run: a finished one may mention it.
    if (!run || status === "interrupted" || (status !== "succeeded" && SERVICE_EXITED.test(text))) {
      factory.requeueInterrupted(issue, entry.stage, text);
      return;
    }
    if (status !== "succeeded") {
      factory.failIssue(issue, entry.stage, text || `run ${status}`);
      return;
    }
    try {
      const result = factory.parseResult(run);
      if (entry.stage === "triage") factory.settleTriage(issue, result);
      else if (entry.stage === "build") factory.settleBuild(issue, result, run);
      else if (entry.stage === "review") factory.settleReview(issue, result, run);
      else if (entry.stage === "merge") factory.settleMerge(issue, result, run);
      else factory.settleLand(issue, result);
      issue.limit_retries = 0;
      issue.interruptions = 0;
      issue.interventions = 0;
    } catch (error) {
      factory.failIssue(issue, entry.stage, error.message);
    }
    // Triage declined the request or moved it to other issues: what waited for it goes back to triage.
    if (entry.stage === "triage" && issue.state === "rejected") await factory.releaseDependents(issue, "declined at triage");
    if (entry.stage === "triage" && issue.state === "split") await factory.releaseDependents(issue, `split into ${issue.children.join(", ")}`);
  } else if (AUDIT_DEFS.includes(entry.def)) {
    factory.settleAudit(entry, run ?? { run_id: entry.run_id, status, result_text: text });
  } else if (entry.schedule && isImportDef(entry.def)) {
    factory.settleImport(entry, run, status, text);
  } else if (entry.schedule) {
    factory.settleScheduled(entry, status, text);
  } else if (entry.report_for) {
    const issue = factory.store.getIssue(entry.report_for);
    if (issue && status !== "succeeded") factory.store.say(issue, "factory", "could not report to the tracker", clip(text, 800) || `report ${status}`);
  } else if (entry.def === "capacity") {
    factory.settleUsage(run, status, text);
  } else if (entry.def === "sync") {
    factory.settleSync(run, status, text);
  } else if (entry.def === "save_files") {
    factory.settleSave(entry, run, status, text);
  } else if (entry.def === "selfcheck" && status === "succeeded") {
    try {
      factory.store.state.env = { ...factory.parseResult(run), checked_at: new Date().toISOString() };
      factory.store.saveState();
    } catch {
      // A malformed selfcheck only costs the environment panel.
    }
  } else if (entry.doctor_for) {
    await factory.settleDoctor(entry, run, status, text);
  } else if (entry.assistant) {
    factory.settleAsk(entry, run, status, text);
  } else if (entry.def === "agent_ping") {
    factory.store.state.agent = { at: new Date().toISOString(), ok: status === "succeeded", detail: clip(text, 400), run_id: entry.run_id };
    factory.store.saveState();
  }
}
