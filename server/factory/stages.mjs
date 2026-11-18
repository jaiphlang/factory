// The four stages the factory drives an issue through, and how each one is
// called: which def, with which arguments.

import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { referencedAttachments, rewriteAttachments } from "../core/attachments.mjs";
import { clip } from "../core/text.mjs";
import { CLOSED_STATES } from "./intake.mjs";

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
  return `${clip(parts.join("\n\n"), 12000)}\n\n${factory.backlog(issue)}`;
}

// What everyone else is doing, so triage can split a request, fold it into
// an issue that has not been built yet, or see that it is already covered.
// Issues that have not started yet show their request or plan; the rest
// show their title and summary.
export function backlog(factory, issue) {
  const OPEN_TEXT = { proposed: "body", queued: "body", needs_info: "body", plan_review: "plan", ready: "plan" };
  const open = factory.store.listIssues().filter((other) => other.id !== issue.id && other.type !== "flows" && !CLOSED_STATES.includes(other.state));
  const done = factory.store.listIssues().filter((other) => other.state === "done").slice(0, 15);
  const line = (other) => `- ${other.id} [${other.state}] ${other.title}${other.summary ? `: ${clip(other.summary, 300)}` : ""}${other.after ? ` (after ${other.after})` : ""}`;
  const entries = open.slice(0, 40).map((other) => {
    const field = OPEN_TEXT[other.state];
    const text = field && other[field] ? `\n  ${clip(other[field], 1500).replace(/\n/g, "\n  ")}` : "";
    return `${line(other)}${text}`;
  });
  return [
    `<backlog note="The other issues in this factory. States queued, needs_info, plan_review and ready have not been built yet.">`,
    "Open:",
    entries.length ? entries.join("\n") : "(none)",
    "Recently done:",
    done.length ? done.map(line).join("\n") : "(none)",
    "</backlog>",
  ].join("\n");
}

// Text for an agent: images it refers to are copied where the agent's
// worker can read them, and the references point there.
export function forAgent(factory, text, def) {
  const names = referencedAttachments(text);
  if (names.length === 0) return text;
  const dir = join(factory.config.handoffDir, "attachments");
  mkdirSync(dir, { recursive: true });
  for (const name of names) {
    const source = factory.store.attachmentPath(name);
    if (source && !existsSync(join(dir, name))) copyFileSync(source, join(dir, name));
  }
  return rewriteAttachments(text, factory.workers.for(def).path(dir));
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
    return ["triage", { id: issue.id, title: issue.title, body: factory.forAgent(clip(issue.body, 40000), "triage"), context: factory.forAgent(factory.triageContext(issue), "triage") }];
  }
  if (stage === "build") {
    const def = issue.type === "flows" ? "edit_flows" : "build";
    const prior = issue.feedback && !issue.fresh ? factory.handoff(issue, def) : "";
    if (def === "edit_flows") {
      return [def, { id: issue.id, instruction: factory.forAgent(clip(issue.body, 20000), def), feedback: factory.forAgent(issue.feedback, def), prior_patch: prior }];
    }
    return [def, { id: issue.id, title: issue.title, plan: factory.forAgent(issue.plan, def), feedback: factory.forAgent(issue.feedback, def), check_cmd: factory.check, prior_patch: prior, model: issue.model ?? "", effort: issue.effort ?? "" }];
  }
  if (stage === "merge") {
    return ["review_merge", {
      id: issue.id,
      title: issue.title,
      plan: factory.forAgent(issue.plan || issue.body, "review_merge"),
      patch: factory.handoff(issue, "review_merge"),
      check_cmd: issue.type === "flows" ? "true" : factory.check,
      mode: issue.approved_patch_id ? "rebase" : "review",
      model: issue.model ?? "",
      effort: issue.effort ?? "",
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
