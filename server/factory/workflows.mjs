// When a worker cannot load the clone's workflows. The worker serves the
// last good ones by itself (server/workers/fallback.mjs); the factory opens
// one workflow edit with the load error so an agent fixes them, updates it
// while the error changes, and closes it once they load again. See
// docs/pipeline.md#when-the-workflows-do-not-load.

import { CLOSED_STATES } from "./intake.mjs";

const FINGERPRINT = "workflows-load";
const TITLE = "Fix the workflows: they do not load";
// An issue nobody works on yet: its plan may still change, or it may close.
const UNSTARTED = ["queued", "ready", "attention"];

const short = (sha) => String(sha ?? "").slice(0, 10);

// The open issue fixing the workflows, if any.
export function loadIssue(factory) {
  return factory.store.listIssues().find((issue) => issue.fingerprint === FINGERPRINT && !CLOSED_STATES.includes(issue.state)) ?? null;
}

function describe(factory, problem) {
  const serving = problem.kind === "fallback"
    ? `so it serves the workflows of ${short(problem.commit)}, the last commit whose workflows loaded`
    : "so it keeps serving the workflows it had loaded";
  return `The ${problem.label} could not load the workflows in ${factory.config.flowsRel} at ${short(problem.failed || factory.repo.head())}, ${serving}. Fix the workflows so they load again: \`jaiph compile\` on them must pass, and every env key a \`use\` clause names must be one the workers grant.

The error:

\`\`\`
${problem.error}
\`\`\``;
}

// Starts a worker that is down, when its retry is due, and reads the defs again.
export async function reviveWorkers(factory) {
  if (await factory.workers.revive()) await factory.loadDefs().catch((error) => factory.log(`reading the defs: ${error.message}`));
}

// Called every tick: goes back to the clone's workflows when they changed,
// and keeps the one issue about a load failure in step.
export async function watchWorkflows(factory) {
  if (await factory.workers.recover(factory.store.state.active)) await factory.loadDefs().catch((error) => factory.log(`reading the defs: ${error.message}`));
  const problems = factory.workers.problems();
  const problem = problems.find((entry) => entry.kind !== "down");
  const record = factory.store.state.workflows_load ?? null;
  if (problem) reportLoadProblem(factory, problem, record);
  // A worker that is down has not loaded anything: no news either way.
  else if (record && problems.length === 0) workflowsRecovered(factory, record);
}

function reportLoadProblem(factory, problem, record) {
  // One report per state of the workflows and of the worker, not one per tick.
  if (record?.tree === problem.tree && record.kind === problem.kind) return;
  const body = describe(factory, problem);
  let issue = loadIssue(factory);
  if (issue && UNSTARTED.includes(issue.state)) {
    issue.body = body;
    issue.plan = body;
    factory.store.say(issue, "factory", "comment", "The workflows still do not load; the plan now says what the worker serves and the newest error.");
  } else if (issue) {
    factory.store.say(issue, "factory", "comment", `The workflows still do not load at ${short(factory.repo.head())}:\n\n${problem.error}`);
  } else {
    // A workflow edit: it skips triage and always waits for a human.
    issue = factory.store.createIssue({ title: TITLE, body, plan: body, source: "factory", by: "factory", state: "ready", type: "flows", risk: 10, priority: "high", fingerprint: FINGERPRINT, note: "the workflows do not load" });
  }
  factory.store.state.workflows_load = { tree: problem.tree, kind: problem.kind, issue: issue.id, at: new Date().toISOString() };
  factory.store.saveState();
  const note = problem.kind === "fallback" ? `serving the last good workflows (${short(problem.commit)}); ${issue.id} fixes them` : `keeping the loaded workflows; ${issue.id} fixes the new ones`;
  factory.store.logDispatch({ at: new Date().toISOString(), kind: "control", note, by: "factory" });
  factory.log(`the ${problem.label} could not load the workflows: ${problem.error.split("\n")[0]}; ${note}`);
}

function workflowsRecovered(factory, record) {
  const issue = record.issue ? factory.store.getIssue(record.issue) : null;
  if (issue && UNSTARTED.includes(issue.state)) {
    factory.store.transition(issue, "rejected", "factory", "the workflows load again; nothing to fix");
  } else if (issue && !CLOSED_STATES.includes(issue.state)) {
    factory.store.say(issue, "factory", "comment", `The workflows load again at ${short(factory.repo.head())}.`);
  }
  delete factory.store.state.workflows_load;
  factory.store.saveState();
  factory.store.logDispatch({ at: new Date().toISOString(), kind: "control", note: "back on the clone's workflows", by: "factory" });
  factory.log("the workers load the clone's workflows again");
}
