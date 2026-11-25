// Settling: what happens when a run finishes. Each stage's result is read,
// checked, and turned into the issue's next state. This is where the gates
// are: the rules about .jaiph, and the decision whether a patch may merge
// without a human.

import { rmSync } from "node:fs";
import { join } from "node:path";

import { PATCH_MAX_BYTES, PATCH_SHOW_LIMIT, forbiddenForFlows, forbiddenForChange, inspectPatch, patchFileSizes, sensitivePaths, workflowPaths } from "../core/patch.mjs";
import { normalizeRisk } from "../core/risk.mjs";
import { clip } from "../core/text.mjs";
import { AUDIT_DEFS } from "./audits.mjs";
import { isImportDef } from "./imports.mjs";
import { STAGES, stageLabel } from "./stages.mjs";

// Where init puts the workflows; the "flows" setting can move them.
const DEFAULT_FLOWS = ".jaiph/factory/flows";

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
// runs directory is writable by later agent runs; the ledger is not.
export function takePatch(factory, issue, run, result, stage) {
  const key = factory.runs.keyForRunId(run.run_id);
  const found = key ? factory.runs.artifactFile(key, "changes.patch") : null;
  if (!found) throw new Error("the run finished without writing its changes.patch artifact");
  if (found.size > PATCH_MAX_BYTES) {
    throw new Error(`the patch is ${megabytes(found.size)}, over the ${megabytes(PATCH_MAX_BYTES)} the factory accepts. Download it from the run's artifacts to see what made it so large.`);
  }
  // A submitted patch keeps the authorship the factory gave it (submit.mjs).
  const text = factory.authoredPatch(issue, factory.runs.readArtifact(key, "changes.patch", PATCH_MAX_BYTES), stage, String(result.base_sha ?? ""));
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
    run_id: run.run_id,
    // Too large to show by default: the page says so and offers it anyway.
    oversize: found.size > PATCH_SHOW_LIMIT
      ? { bytes: found.size, limit: PATCH_SHOW_LIMIT, largest: patchFileSizes(text).slice(0, 3) }
      : null,
  };
  return facts;
}

function megabytes(bytes) {
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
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
  if (factory.refusesPaths(issue, facts, "build")) return;
  factory.store.transition(issue, "built", "agent", `patch ready: ${facts.paths.length} file(s), +${facts.insertions} −${facts.deletions}; check ${result.check}`);
}

// Decides whether a reviewed patch may land with no human. Every
// condition here is computed by the control plane; none is agent output
// except the recommendation itself, which can only say no.
export function mergeDecision(factory, issue, facts) {
  const policy = factory.policy;
  const reasons = [];
  if (issue.type === "flows") return { auto: false, reasons: ["workflow edits always need a human: these files define the factory's gates"] };
  if (facts.malformed) return { auto: false, reasons: [`the patch is malformed: ${facts.malformed}`] };
  if (policy.auto_merge === "off") reasons.push("automatic merging is turned off");
  const risk = normalizeRisk(issue.risk);
  if (risk > policy.risk_threshold) reasons.push(`risk ${risk} is above your threshold of ${policy.risk_threshold}`);
  if (issue.external && !issue.external.trusted) reasons.push(`it came from a ${issue.external.type} issue by ${issue.external.author || "an unknown author"}, who is not in the import schedule's trusted_authors`);
  if (issue.untrusted) reasons.push(`it includes input from ${issue.untrusted}, which came from an author who is not trusted`);
  if (issue.review.recommendation !== "merge") reasons.push(`the reviewing agent says "${issue.review.recommendation}"`);
  if (issue.patch.check !== "passed") reasons.push(`the check command ${issue.patch.check || "did not run"}`);
  if (facts.lines > policy.auto_merge_max_lines) reasons.push(`${facts.lines} changed lines is over the limit of ${policy.auto_merge_max_lines}`);
  if (issue.patch.oversize) reasons.push(`the patch is ${megabytes(issue.patch.oversize.bytes)}, too large to review on the page (largest: ${issue.patch.oversize.largest[0]?.path ?? "?"})`);
  const sensitive = sensitivePaths(facts.paths, policy.sensitive_paths);
  if (sensitive.length) reasons.push(`it touches ${sensitive.slice(0, 5).join(", ")}${sensitive.length > 5 ? ", …" : ""}`);
  // The served workflows define the factory's gates, wherever they live.
  const workflows = workflowPaths(facts.paths, factory.config?.flowsRel ?? DEFAULT_FLOWS);
  if (workflows.length) reasons.push(`it changes the factory's own workflows (${workflows.slice(0, 3).join(", ")}${workflows.length > 3 ? ", …" : ""}), which always need a human`);
  return { auto: reasons.length === 0, reasons };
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

// A reviewer that says no sends the patch back to its builder with the
// notes, up to max_review_fixes rounds; the rebuilt patch is reviewed from
// scratch. Returns true when it did. A submitted patch is never rebuilt
// without you: it waits for you with the reviewer's notes.
function sendBackToBuild(factory, issue) {
  const fixes = issue.review_fixes ?? 0;
  const limit = factory.policy.max_review_fixes;
  if (issue.review.recommendation !== "reject" || ["flows", "patch"].includes(issue.type) || fixes >= limit) return false;
  const notes = issue.review.notes.trim() || issue.review.summary;
  issue.review_fixes = fixes + 1;
  issue.feedback = notes;
  issue.fresh = false;
  issue.approved_patch_id = "";
  factory.store.say(issue, "agent", "review rejected", notes);
  factory.store.transition(issue, "ready", "agent", `reviewer rejected; sent back to build (round ${issue.review_fixes} of ${limit})`);
  return true;
}

// The agent review, run on the commit the patch was built on, outside the
// merge lane. The patch itself is unchanged; the merge step replays it.
export function settleReview(factory, issue, result, run) {
  issue.review = reviewFrom(result, issue.patch?.paths ?? [], run);
  if (sendBackToBuild(factory, issue)) return;
  factory.store.transition(issue, "reviewed", "agent", `agent recommends "${issue.review.recommendation}"; waiting for the merge step`);
}

export function settleMerge(factory, issue, result, run) {
  const approved = issue.approved_patch_id;
  const earlier = issue.review;
  const facts = factory.takePatch(issue, run, result, "merged");
  const conflicts = String(result.conflicts ?? "none");
  // A clean replay that passes the check keeps the earlier review. When the
  // replay needed an agent, or the check fails, the merge step's verdict is
  // the one that counts.
  issue.review = earlier && conflicts === "none" && issue.patch.check === "passed"
    ? { ...earlier, conflicts, highlights: reviewHighlights(earlier.highlights, facts.paths) }
    : reviewFrom(result, facts.paths, run);
  if (factory.refusesPaths(issue, facts, "merge")) return;

  if (issue.type === "patch" && issue.patch.check !== "passed") {
    // No agent rewrites a submitted patch unless you send it to build.
    issue.approved_patch_id = "";
    factory.needsAttention(issue, "reviewed",
      `The check command ${issue.patch.check || "did not run"} once the submitted patch was replayed on ${String(issue.patch.base_sha).slice(0, 12) || "the current commit"}. See the check output in the merge run's log. Send to build has an agent fix it, keeping the submitted patch; Retry runs the merge step again.`,
      "the check fails on the submitted patch");
    return;
  }

  if (approved) {
    // A human approved this change before the base moved. If replaying it
    // changed nothing but line numbers, that approval still stands.
    if (approved === facts.id && issue.patch.check === "passed") {
      factory.store.transition(issue, "approved", "factory", "replayed on the new base unchanged; your approval stands");
      return;
    }
    issue.approved_patch_id = "";
    issue.merge = { auto: false, reasons: [approved === facts.id ? "the check command fails on the new base" : "the patch changed while it was replayed on a newer base, so it needs your review again"] };
    factory.store.transition(issue, "review", "factory", issue.merge.reasons[0]);
    return;
  }

  if (sendBackToBuild(factory, issue)) return;

  issue.merge = factory.mergeDecision(issue, facts);
  if (issue.merge.auto) {
    issue.approved_patch_id = facts.id;
    factory.store.transition(issue, "approved", "agent", `risk ${issue.risk} is within your threshold, agent recommends merging, guardrails pass: merging without review`);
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
}

export async function settle(factory, entry) {
  const worker = factory.workers.byRun(entry);
  const run = await worker.getRun(entry.run_id);
  if (run && run.status === "running") return;
  // A run the doctor is treating ends with its finding (doctor.mjs).
  if (entry.doctor_run && factory.store.state.active.some((item) => item.run_id === entry.doctor_run)) return;
  factory.store.removeActive(entry.run_id);
  const status = run ? run.status : "interrupted";
  const text = run ? run.result_text : "The worker no longer knows this run. It was probably restarted mid-run.";

  if (entry.def === "revert") return factory.settleRevert(entry, run, status, text);
  if (entry.def === "pull_into") {
    factory.store.state.pull = { at: new Date().toISOString(), ok: status === "succeeded", error: status === "succeeded" ? "" : clip(text, 1500) };
    factory.store.saveState();
    return;
  }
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
