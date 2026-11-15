// The four stages the factory drives an issue through, and how each one is
// called: which def, with which arguments.

import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { clip } from "../core/text.mjs";

export const STAGES = {
  triage: { from: "queued", during: "triaging" },
  build: { from: "ready", during: "building" },
  merge: { from: "built", during: "merging" },
  land: { from: "approved", during: "landing" },
};

export function triageContext(factory, issue) {
  const parts = [];
  if (issue.plan) parts.push(`Previous plan:\n${issue.plan}`);
  if (issue.question) parts.push(`You asked: ${issue.question}`);
  for (const entry of issue.thread.filter((item) => item.by === "human").slice(-6)) {
    parts.push(`Human (${entry.kind}): ${entry.text}`);
  }
  return clip(parts.join("\n\n"), 12000);
}

// Puts the issue's current patch where the worker that needs it can read
// it. Agents get this directory read-only.
export function handoff(factory, issue, def) {
  const patch = factory.store.readPatch(issue.id);
  if (patch === null) return "";
  const file = join(factory.config.handoffDir, `${issue.id}.patch`);
  writeFileSync(file, patch);
  return factory.workers.for(def).path(file);
}

export function stageCall(factory, stage, issue) {
  if (stage === "triage") {
    return ["triage", { id: issue.id, title: issue.title, body: clip(issue.body, 40000), context: factory.triageContext(issue) }];
  }
  if (stage === "build") {
    const def = issue.type === "flows" ? "edit_flows" : "build";
    const prior = issue.feedback && !issue.fresh ? factory.handoff(issue, def) : "";
    if (def === "edit_flows") {
      return [def, { id: issue.id, instruction: clip(issue.body, 20000), feedback: issue.feedback, prior_patch: prior }];
    }
    return [def, { id: issue.id, title: issue.title, plan: issue.plan, feedback: issue.feedback, check_cmd: factory.check, prior_patch: prior }];
  }
  if (stage === "merge") {
    return ["review_merge", {
      id: issue.id,
      title: issue.title,
      plan: issue.plan || issue.body,
      patch: factory.handoff(issue, "review_merge"),
      check_cmd: issue.type === "flows" ? "true" : factory.check,
      mode: issue.approved_patch_id ? "rebase" : "review",
    }];
  }
  return ["land", { id: issue.id, patch: factory.handoff(issue, "land"), base_sha: issue.patch.base_sha, kind: issue.type }];
}

export async function startStage(factory, stage, issue) {
  const { during } = STAGES[stage];
  const from = issue.state;
  // Claim first: a crash between the request and the state write must
  // leave the issue visibly in flight, never silently runnable twice.
  factory.store.transition(issue, during, "factory", `starting ${stage === "merge" ? "review & merge" : stage}`);
  try {
    const [def, args] = factory.stageCall(stage, issue);
    const run = await factory.dispatch(def, args, { issue: issue.id, stage, lane: stage === "merge" || stage === "land" });
    if (stage === "build") issue.attempts += 1;
    issue.runs.push({ run_id: run.run_id, def, started_at: new Date().toISOString(), status: "running" });
    factory.store.saveIssue(issue);
  } catch (error) {
    factory.store.transition(issue, from, "factory", `could not start ${stage}: ${error.message}`);
    throw error;
  }
}
