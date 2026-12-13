// Settling: what happens when a run finishes. Each stage's result is read,
// checked, and turned into the issue's next state. This is where the rules
// about .jaiph are; whether a patch may merge without a human is decided in
// gates.mjs, and where the scores and the reviewer send an issue back in
// verdicts.mjs.

import { rmSync } from "node:fs";
import { join } from "node:path";

import { PATCH_MAX_BYTES, inspectPatch, takeKeyChanges, workflowPaths } from "../core/patch.mjs";
import { clip, hitUsageLimit, megabytes } from "../core/text.mjs";
import { DEFAULT_FLOWS, forbiddenPaths, recordPatch } from "./patch-record.mjs";
import { noteRunDir, runKey } from "./run-dir.mjs";
import { copyIncomplete, waitsForWriter, whereLooked } from "./settle-wait.mjs";
import { STAGES, cancelledByPerson, stageKey, stageLabel, statusOf } from "./stages.mjs";

export { DEFAULT_FLOWS };

const MAX_INTERRUPTIONS = 3;
// What the worker reports for a run whose service process died with it.
const SERVICE_EXITED = /service process exited/i;
// What Jaiph reports when an agent's answer does not match a typed
// prompt's `returns` schema. Jaiph fails the step and does not retry it.
const SCHEMA_MISMATCH = /prompt response (?:field|missing required field)|prompt returned invalid JSON/;

// `issue` is a view or a draft (store.draft); either is written once.
export async function needsAttention(factory, issue, from, message, note) {
  await factory.store.update(issue, (draft, op) => {
    draft.error = clip(message, 6000);
    draft.failed_from = from;
    draft.after_closed = "";
    op.transition("attention", "factory", note);
  });
}

// A run cut off by a restart of the factory or its worker (gone, marked
// interrupted, or failed with the service-exited text) failed through no
// fault of its own. Triage, build, agent review and the check redo their work from
// scratch, so they go back in line, a few times at most in a row. Landing
// waits for a human: it may have committed before it was cut off.
export async function requeueInterrupted(factory, issue, stage, message) {
  const key = stageKey(stage);
  // An Integrate that landed before its result was recorded is finished.
  if (await factory.finishLanded?.(issue)) return;
  const count = issue.interruptions ?? 0;
  if (key === "land" || count >= MAX_INTERRUPTIONS) {
    await factory.failIssue(issue, key, message);
    return;
  }
  await factory.store.update(issue, (draft, op) => {
    draft.interruptions = count + 1;
    op.transition(STAGES[key].from, "factory", `${stageLabel(key)} was interrupted by a restart; back in line`);
  });
}

export async function failIssue(factory, issue, stage, message) {
  const key = stageKey(stage);
  const { from } = STAGES[key];
  if (key !== "land" && hitUsageLimit(message) && issue.limit_retries < 3) {
    // Not the issue's fault. Put it back in line and read capacity again
    // before anything else starts, so the workflows can pick an agent with
    // room.
    await factory.capacityExhausted(`${key} of ${issue.id} stopped on a usage limit; reading capacity again`);
    await factory.store.update(issue, (draft, op) => {
      draft.limit_retries += 1;
      op.transition(from, "factory", `${key} stopped on a usage limit; back in line`);
    });
    return;
  }
  if (SCHEMA_MISMATCH.test(message)) {
    const text = `The agent's answer did not have the shape the ${stageLabel(stage)} asks for, so the run failed (Jaiph checks it against the prompt's returns schema and does not retry). Retry runs it again.\n\n${message}`;
    await factory.needsAttention(issue, from, text, `${stageLabel(stage)} failed: the agent's answer did not match its schema`);
    return;
  }
  await factory.needsAttention(issue, from, message, `${stageLabel(stage)} failed`);
}

// Reads the patch a run produced and snapshots it into the ledger. The
// runs directory is writable by later agent runs; the ledger is not. The directory is
// the one the worker reported (`run.key`, from the active entry), else the dispatched
// run by its id (run-dir.mjs). Integrate writes the replayed patch of one it held back (`artifact`, <id>.replayed.patch).
export async function takePatch(factory, issue, run, result, stage, artifact = "changes.patch") {
  const key = runKey(factory, run.run_id, run);
  const found = key ? factory.runs.artifactFile(key, artifact) : null;
  if (!found) throw new Error(`the run finished without writing its ${artifact} artifact. ${whereLooked(factory, key, run, artifact)}`);
  if (found.size > PATCH_MAX_BYTES) {
    throw new Error(`the patch is ${megabytes(found.size)}, over the ${megabytes(PATCH_MAX_BYTES)} the factory accepts. Download it from the run's artifacts to see what made it so large.`);
  }
  // A submitted patch keeps the authorship the factory gave it (submit.mjs).
  const text = await factory.authoredPatch(issue, factory.runs.readArtifact(key, artifact, PATCH_MAX_BYTES), stage, String(result.base_sha ?? ""));
  const facts = inspectPatch(text);
  if (facts.paths.length === 0 && !facts.malformed) throw new Error("the run produced a patch that changes no file");
  await recordPatch(factory, issue, text, facts, { stage, base_sha: String(result.base_sha ?? ""), check: String(result.check ?? ""), check_reason: String(result.check_reason ?? ""), run_id: run.run_id, bytes: found.size });
  return facts;
}

// A patch that is not one git would write may change more than the paths
// read from it, so it is refused. Returns true when it was.
export async function refusesMalformed(factory, issue, facts, stage) {
  if (!facts.malformed) return false;
  await factory.needsAttention(
    issue,
    "ready",
    `The patch is not one git writes, so git am could apply changes the checks never read: ${facts.malformed}. Retry builds it again.`,
    `patch refused after ${stage}: it is malformed`,
  );
  return true;
}

// The rule that keeps agents out of the factory's own workflows, and a
// workflow edit out of the project. Returns true when the patch broke it.
export async function refusesPaths(factory, issue, facts, stage) {
  if (await factory.refusesMalformed(issue, facts, stage)) return true;
  const flows = issue.type === "flows";
  const flowsRel = factory.config?.flowsRel ?? DEFAULT_FLOWS;
  const bad = forbiddenPaths(factory, issue, facts);
  if (bad.length === 0) return false;
  await factory.needsAttention(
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
export async function settleBuild(factory, issue, result, run) {
  const status = statusOf("build", result);
  if (status === "needs_info") return builderAsks(factory, issue, result);
  if (status === "failed") {
    const reason = String(result.reason ?? "").trim() || "The builder gave no reason.";
    await factory.needsAttention(issue, "ready", `The builder could not build this: ${reason}\n\nAdd a note to send the issue back to triage with it, or retry to build it again.`, "the builder could not build it");
    return;
  }
  const facts = await factory.takePatch(issue, run, result, "built");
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
  issue.key_changes = takeKeyChanges(null, result, (await factory.store.readPatch?.(issue.id)) ?? "", "build");
  if (await factory.refusesPaths(issue, facts, "build")) return;
  if (await factory.askAfterBuild(issue)) return;
  const score = issue.confidence ? `; confidence ${issue.confidence.score ?? "not scored"}` : "";
  // The agent review is next, on this patch at its base.
  const testsNote = result.check === "not_run" ? "tests run in Integrate" : `tests ${result.check || "not run"}`;
  await factory.store.transition(issue, "built", "agent", `patch ready: ${facts.paths.length} file(s), +${facts.insertions} −${facts.deletions}; ${testsNote}${score}; waiting for agent review`);
}

// The builder cannot go on without an answer only the requester has. The
// answer sends the issue to triage, like triage's own question; a workflow
// edit skips triage, so its answer goes to its next attempt (actions.mjs).
async function builderAsks(factory, issue, result) {
  const question = String(result.question ?? "").trim();
  if (!question) throw new Error("The builder answered needs_info without a question.");
  issue.question = question;
  issue.form = null;
  await factory.store.say(issue, "agent", "question", question);
  await factory.store.transition(issue, "needs_info", "agent", "the builder needs an answer");
}

// "backend:model" when the build said which agent built it, else "".
function builtBy(result) {
  if (typeof result.built_by === "string" && result.built_by.trim()) return clip(result.built_by.trim(), 80);
  const backend = typeof result.backend === "string" ? result.backend.trim() : "";
  const model = typeof result.model === "string" ? result.model.trim() : "";
  return backend && model ? clip(`${backend}:${model}`, 80) : "";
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
  await factory.store.transition(issue, "done", "factory", `landed as ${issue.commit.slice(0, 10)} on ${factory.baseBranch} in the factory's clone`);
  // The landed snapshot moves only after the commit is complete, so a
  // sibling never reads the clone mid-landing.
  factory.refreshLanded?.();
  await factory.noteConflicts?.();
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
    await noteRunDir(factory, entry, run);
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
      await factory.remoteUnreached(entry);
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
  if (await waitsForWriter(factory, entry)) return;
  await factory.store.removeActive(entry.run_id);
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
    // Settling works on a draft of the issue (store.draft): the stage's
    // writes go through update, which refuses a draft the issue moved past.
    const issue = factory.store.draft(entry.issue);
    // A stage that no longer runs alone (an older check or rebase run) has
    // nothing to settle.
    if (!issue || !STAGES[stage] || stage === "check" || issue.state !== STAGES[stage].during) return;
    const record = issue.runs.find((item) => item.run_id === entry.run_id);
    if (record) record.status = status;
    const caller = entry.cancelled_by?.caller ?? entry.cancelled_by; // an older entry holds the caller alone
    if (cancelledByPerson({ cancelled_by: caller }) && status !== "succeeded") {
      // Your cancel is not a failure: say so, and how to go on.
      const label = stageLabel(stage);
      await factory.needsAttention(issue, STAGES[stage].from,
        `You cancelled this ${label}. Add a note to send the issue back to triage with it, or retry to run the ${label} again.`,
        `${label} cancelled by you`);
      return;
    }
    if (caller === "doctor" && status !== "succeeded") return factory.afterDoctor(issue, entry);
    if (status === "cancelled" && factory.cutOffByFactory(entry)) {
      await factory.requeueInterrupted(issue, stage, text);
      return;
    }
    // The text is only trusted on a failed run: a finished one may mention it.
    // A run lost on a remote worker is failed, never run again here.
    if (worker.connector?.facts.overNetwork && (!run || status === "interrupted")) return factory.remoteLost(entry);
    if (!run || status === "interrupted" || (status !== "succeeded" && SERVICE_EXITED.test(text)) || factory.cutOffByShutdown(status, text)) {
      await factory.requeueInterrupted(issue, stage, text);
      return;
    }
    if (status !== "succeeded") {
      await factory.failIssue(issue, stage, text || `run ${status}`);
      return;
    }
    try {
      const result = factory.parseResult(run);
      if (stage === "triage") await factory.settleTriage(issue, result);
      else if (stage === "build") await factory.settleBuild(issue, result, run);
      else if (stage === "review") await factory.settleReview(issue, result, run);
      else await factory.settleLand(issue, result);
    } catch (error) {
      await factory.failIssue(issue, stage, error.message);
      return releaseAfterTriage(factory, stage, issue);
    }
    // A stage that succeeded starts the retry counts again.
    if (issue.limit_retries || issue.interruptions || issue.interventions) {
      await factory.store.update(issue, (draft) => {
        draft.limit_retries = 0;
        draft.interruptions = 0;
        draft.interventions = 0;
      });
    }
    await releaseAfterTriage(factory, stage, issue);
  } else if (entry.schedule) {
    await factory.settleScheduled(entry, status, text, run);
  } else if (entry.def === "capacity" || entry.def === "capacity_quota") {
    await factory.settleUsage(run, status, text);
  } else if (entry.def === "sync") {
    await factory.settleSync(entry, run, status, text);
  } else if (entry.def === "save_files") {
    await factory.settleSave(entry, run, status, text);
  } else if (entry.def === "selfcheck" && status === "succeeded") {
    try {
      factory.store.state.env = { ...factory.parseResult(run), checked_at: new Date().toISOString() };
      await factory.store.saveState();
    } catch {
      // A malformed selfcheck only costs the environment panel.
    }
  } else if (entry.doctor_for) {
    await factory.settleDoctor(entry, run, status, text);
  } else if (entry.assistant) {
    factory.settleAsk(entry, run, status, text);
  } else if (entry.def === "agent_ping" && entry.probe) {
    await factory.settleQuotaProbe(entry, status, text);
  } else if (entry.def === "agent_ping") {
    factory.store.state.agent = { at: new Date().toISOString(), ok: status === "succeeded", detail: clip(text, 400), run_id: entry.run_id };
    await factory.store.saveState();
  }
}

// Triage declined the request or moved it to other issues: what waited for
// it goes back to triage.
async function releaseAfterTriage(factory, stage, issue) {
  if (stage !== "triage") return;
  if (issue.state === "rejected") await factory.releaseDependents(issue, "declined at triage");
  if (issue.state === "split") await factory.releaseDependents(issue, `split into ${issue.children.join(", ")}`);
}
