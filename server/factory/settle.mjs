// Settling: what happens when a run finishes. Each stage's result is read,
// checked, and turned into the issue's next state. This is where the rules
// about .jaiph are; whether a patch may merge without a human is decided in
// gates.mjs, and where the scores and the reviewer send an issue back in
// verdicts.mjs.

import { rmSync } from "node:fs";
import { join } from "node:path";

import { PATCH_MAX_BYTES, inspectPatch, takeKeyChanges, workflowPaths } from "../core/patch.mjs";
import { clip, megabytes } from "../core/text.mjs";
import { DEFAULT_FLOWS, forbiddenPaths, recordPatch } from "./patch-record.mjs";
import { noteRunDir, runKey } from "./run-dir.mjs";
import { copyIncomplete, waitsForWriter, whereLooked } from "./settle-wait.mjs";
import { STAGES, cancelledByPerson, stageKey, stageLabel, statusOf } from "./stages.mjs";

export { DEFAULT_FLOWS };

const MAX_INTERRUPTIONS = 3;
// What the worker reports for a run whose service process died with it.
const SERVICE_EXITED = /service process exited/i;
const USAGE_LIMIT = /usage limit|session limit|rate.?limit|limit reached|hit your [a-z ]*limit|out of (extra )?usage|quota exceeded|credit balance is too low/i;
// What Jaiph reports when an agent's answer does not match a typed
// prompt's `returns` schema. Jaiph fails the step and does not retry it.
const SCHEMA_MISMATCH = /prompt response (?:field|missing required field)|prompt returned invalid JSON/;

export function needsAttention(factory, issue, from, message, note) {
  issue.error = clip(message, 6000);
  issue.failed_from = from;
  issue.after_closed = "";
  factory.store.transition(issue, "attention", "factory", note);
}

// A run cut off by a restart of the factory or its worker (gone, marked
// interrupted, or failed with the service-exited text) failed through no
// fault of its own. Triage, build, agent review and the check redo their work from
// scratch, so they go back in line, a few times at most in a row. Landing
// waits for a human: it may have committed before it was cut off.
export function requeueInterrupted(factory, issue, stage, message) {
  const key = stageKey(stage);
  const count = issue.interruptions ?? 0;
  if (key === "land" || count >= MAX_INTERRUPTIONS) {
    factory.failIssue(issue, key, message);
    return;
  }
  issue.interruptions = count + 1;
  factory.store.transition(issue, STAGES[key].from, "factory", `${stageLabel(key)} was interrupted by a restart; back in line`);
}

export function failIssue(factory, issue, stage, message) {
  const key = stageKey(stage);
  const { from } = STAGES[key];
  if (key !== "land" && USAGE_LIMIT.test(message) && issue.limit_retries < 3) {
    // Not the issue's fault. Put it back in line and read capacity again
    // before anything else starts, so the workflows can pick an agent with
    // room.
    issue.limit_retries += 1;
    factory.capacityExhausted(`${key} of ${issue.id} stopped on a usage limit; reading capacity again`);
    factory.store.transition(issue, from, "factory", `${key} stopped on a usage limit; back in line`);
    return;
  }
  if (SCHEMA_MISMATCH.test(message)) {
    const text = `The agent's answer did not have the shape the ${stageLabel(stage)} asks for, so the run failed (Jaiph checks it against the prompt's returns schema and does not retry). Retry runs it again.\n\n${message}`;
    factory.needsAttention(issue, from, text, `${stageLabel(stage)} failed: the agent's answer did not match its schema`);
    return;
  }
  factory.needsAttention(issue, from, message, `${stageLabel(stage)} failed`);
}

// Reads the patch a run produced and snapshots it into the ledger. The
// runs directory is writable by later agent runs; the ledger is not. The directory is
// the one the worker reported (`run.key`, from the active entry), else the dispatched
// run by its id (run-dir.mjs). Integrate writes the replayed patch of one it held back (`artifact`, <id>.replayed.patch).
export function takePatch(factory, issue, run, result, stage, artifact = "changes.patch") {
  const key = runKey(factory, run.run_id, run);
  const found = key ? factory.runs.artifactFile(key, artifact) : null;
  if (!found) throw new Error(`the run finished without writing its ${artifact} artifact. ${whereLooked(factory, key, run, artifact)}`);
  if (found.size > PATCH_MAX_BYTES) {
    throw new Error(`the patch is ${megabytes(found.size)}, over the ${megabytes(PATCH_MAX_BYTES)} the factory accepts. Download it from the run's artifacts to see what made it so large.`);
  }
  // A submitted patch keeps the authorship the factory gave it (submit.mjs).
  const text = factory.authoredPatch(issue, factory.runs.readArtifact(key, artifact, PATCH_MAX_BYTES), stage, String(result.base_sha ?? ""));
  const facts = inspectPatch(text);
  if (facts.paths.length === 0 && !facts.malformed) throw new Error("the run produced a patch that changes no file");
  recordPatch(factory, issue, text, facts, { stage, base_sha: String(result.base_sha ?? ""), check: String(result.check ?? ""), run_id: run.run_id, bytes: found.size });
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
  const bad = forbiddenPaths(factory, issue, facts);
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

// The builder (build, or rewire for a workflow edit) answers built,
// needs_info or failed. Only built has a patch.
export function settleBuild(factory, issue, result, run) {
  const status = statusOf("build", result);
  if (status === "needs_info") return builderAsks(factory, issue, result);
  if (status === "failed") {
    const reason = String(result.reason ?? "").trim() || "The builder gave no reason.";
    factory.needsAttention(issue, "ready", `The builder could not build this: ${reason}\n\nAdd a note to send the issue back to triage with it, or retry to build it again.`, "the builder could not build it");
    return;
  }
  const facts = factory.takePatch(issue, run, result, "built");
  issue.feedback = "";
  issue.fresh = false;
  issue.review = null;
  issue.merge = null;
  issue.approved_patch_id = "";
  issue.approved_change_id = "";
  delete issue.conflict_note;
  // Kept only when known: the ledger does not store an empty field.
  const by = builtBy(result);
  if (by) issue.built_by = by;
  else delete issue.built_by;
  factory.scoreBuild(issue, result);
  issue.key_changes = takeKeyChanges(null, result, factory.store.readPatch?.(issue.id) ?? "", "build");
  if (factory.refusesPaths(issue, facts, "build")) return;
  if (factory.askAfterBuild(issue)) return;
  const score = issue.confidence ? `; confidence ${issue.confidence.score ?? "not scored"}` : "";
  // The agent review is next, on this patch at its base.
  factory.store.transition(issue, "built", "agent", `patch ready: ${facts.paths.length} file(s), +${facts.insertions} −${facts.deletions}; tests ${result.check || "not run"}${score}; waiting for agent review`);
}

// The builder cannot go on without an answer only the requester has. The
// answer sends the issue to triage, like triage's own question; a workflow
// edit skips triage, so its answer goes to its next attempt (actions.mjs).
function builderAsks(factory, issue, result) {
  const question = String(result.question ?? "").trim();
  if (!question) throw new Error("The builder answered needs_info without a question.");
  issue.question = question;
  issue.form = null;
  factory.store.say(issue, "agent", "question", question);
  factory.store.transition(issue, "needs_info", "agent", "the builder needs an answer");
}

// "backend:model" when the build said which agent built it, else "".
function builtBy(result) {
  if (typeof result.built_by === "string" && result.built_by.trim()) return clip(result.built_by.trim(), 80);
  const backend = typeof result.backend === "string" ? result.backend.trim() : "";
  const model = typeof result.model === "string" ? result.model.trim() : "";
  return backend && model ? clip(`${backend}:${model}`, 80) : "";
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

// The review record a result becomes. `status` is approve, reject or
// unsure (core/status.mjs).
export function reviewFrom(result, paths, run, patch = {}) {
  return {
    status: statusOf("review", result),
    reason: String(result.reason ?? "").trim(),
    summary: String(result.summary ?? ""),
    notes: String(result.notes ?? ""),
    conflicts: String(result.conflicts ?? "none"),
    highlights: reviewHighlights(result.highlights, paths),
    run_id: run.run_id,
    // The change this review judged (core/patch.mjs).
    change_id: patch.change_id ?? "",
    patch_id: patch.id ?? "",
  };
}

// The agent review of the builder's patch. Its status, notes and scores
// are what the gates and the human review see: approve with the gates
// satisfied makes the patch approved, waiting for Integrate; reject goes
// back to its builder; unsure, or anything a gate holds, waits for a
// person in Review.
export function settleReview(factory, issue, result, run) {
  const patch = issue.patch ?? {};
  issue.review = reviewFrom(result, patch.paths ?? [], run, { id: patch.id, change_id: patch.change_id });
  issue.key_changes = takeKeyChanges(issue.key_changes, result, factory.store.readPatch?.(issue.id) ?? "", "review");
  factory.scoreReview(issue, result);
  if (factory.sendBack(issue)) return;
  factory.landOrReview(issue, {
    id: patch.id ?? "",
    change: patch.change_id ?? "",
    paths: patch.paths ?? [],
    lines: (patch.insertions ?? 0) + (patch.deletions ?? 0),
    malformed: "",
  });
}

// Whether a landed patch changes the served workflows: a workflow edit, or a
// change whose patch touches the workflows directory. Landing it validates
// the workflows and rolls back when they break; the worker then restarts.
export function changesWorkflows(factory, issue) {
  return issue.type === "flows" || workflowPaths(issue.patch?.paths ?? [], factory.config?.flowsRel ?? DEFAULT_FLOWS).length > 0;
}

// The landing after Integrate validated the workflows it changed
// (validate_landed).
export async function settleLand(factory, issue, result) {
  issue.commit = issue.landing?.commit || String(result.commit ?? "");
  delete issue.landing;
  issue.landed_at = new Date().toISOString();
  rmSync(join(factory.config.handoffDir, `${issue.id}.patch`), { force: true });
  if (factory.changesWorkflows(issue)) factory.flowsChanged = true;
  factory.store.transition(issue, "done", "factory", `landed as ${issue.commit.slice(0, 10)} on ${factory.baseBranch} in the factory's clone`);
  // The landed snapshot moves only after the commit is complete, so a
  // sibling never reads the clone mid-landing.
  factory.refreshLanded?.();
  factory.noteConflicts?.();
  await factory.afterLanding?.(issue);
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

// The connection was refused, not just slow: nothing listens there.
function refused(error) {
  return error?.name === "TypeError" && error?.cause?.code === "ECONNREFUSED";
}

export async function settle(factory, entry) {
  const worker = factory.workers.byRun(entry);
  let run;
  try {
    run = await worker.getRun(entry.run_id);
    noteRunDir(factory, entry, run);
    // A run kept by its worker (remote, or inside a local container) has its
    // journal and artifacts copied here first (workspace/remote-runs.mjs).
    if (run && factory.runs?.keeps?.(worker)) {
      const pulled = factory.runs.pull(entry, run);
      if (run.status === "running") pulled.catch(() => {});
      else if (!(await pulled) && copyIncomplete(factory, entry)) return;
    }
  } catch (error) {
    if (!workerSilent(error)) throw error;
    factory.log(`${worker.label} did not answer for ${entry.run_id}: ${error.message}`);
    if (worker.connector?.facts.overNetwork) {
      factory.remoteUnreached(entry);
      return;
    }
    // A container that refuses connections and fails its health check is
    // gone: its runs are settled as interrupted, so the existing retry
    // rules apply to them, and the rest of the tick goes on. One that
    // exited and is starting again is not gone yet.
    if (!refused(error) || worker.restarting || (await worker.health?.())) return;
    run = null;
  }
  if (worker.connector?.facts.overNetwork) factory.remoteMisses?.delete(entry.run_id);
  factory.incompleteCopies?.delete(entry.run_id);
  if (run && run.status === "running") return;
  // A run the doctor is treating ends with its finding (doctor.mjs).
  if (entry.doctor_run && factory.store.state.active.some((item) => item.run_id === entry.doctor_run)) return;
  // The result waits for a writer of the clone that is still running.
  if (waitsForWriter(factory, entry)) return;
  factory.store.removeActive(entry.run_id);
  await factory.workers?.releaseRun?.(entry.run_id);
  // Settled: the factory's copy is the run now, so a worker that kept it frees its own.
  if (run) void factory.runs?.release?.(worker, run);
  if (run) run.key = entry.key ?? null;
  const status = run ? run.status : "interrupted";
  const text = run ? run.result_text : "The worker no longer knows this run. It was probably restarted mid-run.";

  // A sync's or an undo's rewrite that changed the workflows, validated.
  if (entry.validates) return factory.settleValidated(entry, run, status, text);
  if (entry.def === "undo" || entry.def === "revert") return factory.settleUndo(entry, run, status, text); // stored def name
  if (entry.def === "ship") return factory.settleShip(entry, run, status, text);
  // Integrate settles every issue it took, landed or not (integrate-settle.mjs).
  if (entry.batch) return factory.settleIntegrateRun(entry, run, status, text);
  const stage = stageKey(entry.stage);
  if (entry.issue) {
    const issue = factory.store.getIssue(entry.issue);
    // A stage that no longer runs alone (an older check or rebase run) has
    // nothing to settle.
    if (!issue || !STAGES[stage] || stage === "check" || issue.state !== STAGES[stage].during) return;
    const record = issue.runs.find((item) => item.run_id === entry.run_id);
    if (record) record.status = status;
    const caller = entry.cancelled_by?.caller ?? entry.cancelled_by; // an older entry holds the caller alone
    if (cancelledByPerson({ cancelled_by: caller }) && status !== "succeeded") {
      // Your cancel is not a failure: say so, and how to go on.
      const label = stageLabel(stage);
      factory.needsAttention(issue, STAGES[stage].from,
        `You cancelled this ${label}. Add a note to send the issue back to triage with it, or retry to run the ${label} again.`,
        `${label} cancelled by you`);
      return;
    }
    if (caller === "doctor" && status !== "succeeded") return factory.afterDoctor(issue, entry);
    if (status === "cancelled" && factory.cutOffByFactory(entry)) {
      factory.requeueInterrupted(issue, stage, text);
      return;
    }
    // The text is only trusted on a failed run: a finished one may mention it.
    // A run lost on a remote worker is failed, never run again here.
    if (worker.connector?.facts.overNetwork && (!run || status === "interrupted")) return factory.remoteLost(entry);
    if (!run || status === "interrupted" || (status !== "succeeded" && SERVICE_EXITED.test(text)) || factory.cutOffByShutdown(status, text)) {
      factory.requeueInterrupted(issue, stage, text);
      return;
    }
    if (status !== "succeeded") {
      factory.failIssue(issue, stage, text || `run ${status}`);
      return;
    }
    try {
      const result = factory.parseResult(run);
      if (stage === "triage") factory.settleTriage(issue, result);
      else if (stage === "build") factory.settleBuild(issue, result, run);
      else if (stage === "review") factory.settleReview(issue, result, run);
      else await factory.settleLand(issue, result);
      issue.limit_retries = 0;
      issue.interruptions = 0;
      issue.interventions = 0;
    } catch (error) {
      factory.failIssue(issue, stage, error.message);
    }
    // Triage declined the request or moved it to other issues: what waited for it goes back to triage.
    if (stage === "triage" && issue.state === "rejected") await factory.releaseDependents(issue, "declined at triage");
    if (stage === "triage" && issue.state === "split") await factory.releaseDependents(issue, `split into ${issue.children.join(", ")}`);
  } else if (entry.schedule) {
    factory.settleScheduled(entry, status, text, run);
  } else if (entry.def === "capacity") {
    factory.settleUsage(run, status, text);
  } else if (entry.def === "sync") {
    await factory.settleSync(entry, run, status, text);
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
  } else if (entry.def === "agent_ping" && entry.probe) {
    factory.settleQuotaProbe(entry, status, text);
  } else if (entry.def === "agent_ping") {
    factory.store.state.agent = { at: new Date().toISOString(), ok: status === "succeeded", detail: clip(text, 400), run_id: entry.run_id };
    factory.store.saveState();
  }
}
