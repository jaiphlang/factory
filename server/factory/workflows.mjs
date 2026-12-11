// The workers and the clone's workflows. When the workflows change, a fresh
// agent container takes them, tried again until it starts. When a worker
// cannot load them, it serves the last good ones by itself
// (server/workers/fallback.mjs) or the shipped ones (server/workers/worker.mjs);
// the factory opens one workflow edit with the load error so an agent fixes
// them, updates it while the error changes, and closes it once they load
// again. See docs/pipeline.md#when-the-workflows-do-not-load.

import { ActionError } from "../core/errors.mjs";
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

const SERVING = {
  fallback: (problem) => `so it serves the workflows of ${short(problem.commit)}, the last commit whose workflows loaded`,
  shipped: () => "and no earlier commit's workflows load, so it serves the workflows shipped with this installation, for syncing and landing only",
  reload: () => "so it keeps serving the workflows it had loaded",
};

function describe(factory, problem) {
  const serving = SERVING[problem.kind](problem);
  return `The ${problem.label} could not load the workflows in ${factory.config.flowsRel} at ${short(problem.failed || factory.repo.head())}, ${serving}. Fix the workflows so they load again: \`jaiph compile\` on them must pass, and every env key a \`use\` clause names must be one the workers grant.

The error:

\`\`\`
${problem.error}
\`\`\``;
}

const readDefs = (factory) => factory.loadDefs().catch((error) => factory.log(`reading the defs: ${error.message}`));

// A failed agent refresh is tried again after 1, 2, 4, 8, then every 15 minutes.
const RETRY_MS = 60 * 1000;
const RETRY_MAX_MS = 15 * 60 * 1000;

export function refreshDelay(attempts) {
  return Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** (attempts - 1));
}

// Starts a worker that is down, when its retry is due, and reads the defs again.
export async function reviveWorkers(factory) {
  if (await factory.workers.revive()) await readDefs(factory);
  await noteRemoteWorker(factory);
}

// Activity gets one line when the remote agent worker goes down and one when
// it is up again, never one per attempt: the status and the banner carry the
// current reason, replaced in place.
async function noteRemoteWorker(factory) {
  const { workers } = factory;
  if (!workers.agent?.connector?.facts.overNetwork) return;
  const down = workers.problems().find((problem) => problem.role === "agent" && problem.kind === "down");
  const was = factory.remoteDown ?? false;
  if (down && !was) await factory.store.logDispatch({ at: new Date().toISOString(), kind: "control", note: `cannot use the ${down.label}: ${down.error}`, by: "factory" });
  else if (!down && was && workers.up("agent")) await factory.store.logDispatch({ at: new Date().toISOString(), kind: "control", note: `connected to the ${workers.agent.label}`, by: "factory" });
  else if (!down && was) return;
  factory.remoteDown = Boolean(down);
}

// Retry now on the banner: the next attempt starts at once, without waiting
// for the tick; the status shows how it went.
export async function retryWorker(factory, by = "human") {
  if (!factory.workers.retryNow()) throw new ActionError("The agent worker is not waiting to try again.");
  await factory.store.logDispatch({ at: new Date().toISOString(), kind: "control", note: "retried the agent worker", by });
  reviveWorkers(factory).catch((error) => factory.log(`retrying the agent worker: ${error.message}`));
}

// Accept in Settings: pins the host key the owner compared, then connects.
export async function trustWorkerHost(factory, fingerprint, by = "human") {
  try {
    factory.workers.trustHost(fingerprint);
  } catch (error) {
    throw new ActionError(error.message);
  }
  await factory.store.logDispatch({ at: new Date().toISOString(), kind: "control", note: `accepted the host key ${fingerprint} for the agent worker`, by });
  if (factory.workers.retryNow()) reviveWorkers(factory).catch((error) => factory.log(`connecting to the agent worker: ${error.message}`));
}

// After the workflows change: a fresh agent container reads them while runs
// in flight finish on the old one. The request stays until the fresh one
// starts; until then agent work waits, and a failed try is repeated with a
// growing delay (factory.refresh), at once when the workflows change again.
export async function applyFlowChanges(factory, now = Date.now()) {
  if (!factory.flowsChanged) return;
  const { workers } = factory;
  // A local worker reloads its files on change, and an agent container that
  // is not running reads the clone's workflows when it starts again.
  if (!workers.agent.connector?.facts.freshOnChange || !workers.agent.running) {
    factory.flowsChanged = false;
    factory.refresh = null;
    await readDefs(factory);
    return;
  }
  const tree = workers.flowsTree();
  const last = factory.refresh?.tree === tree ? factory.refresh : null;
  if (last && now < last.next) return;
  const running = factory.store.state.active.filter((entry) => entry.role !== "host").map((entry) => entry.run_id);
  factory.log(running.length ? `workflows changed; starting a fresh agent worker while ${running.length} run(s) finish on the old one` : "workflows changed; restarting the agent worker");
  try {
    await workers.refreshAgent(running);
  } catch (error) {
    const attempts = (last?.attempts ?? 0) + 1;
    factory.refresh = { attempts, next: now + refreshDelay(attempts), tree, error: error.message };
    factory.log(`the agent worker could not start on the changed workflows (try ${attempts}); trying again in ${refreshDelay(attempts) / 60000} min: ${error.message}`);
    return;
  }
  await workflowsApplied(factory);
}

// The agent container started on the clone's workflows as they are now,
// so a change waiting for one is applied: the request ends and the defs
// are read again.
async function workflowsApplied(factory) {
  factory.flowsChanged = false;
  factory.refresh = null;
  await readDefs(factory);
}

// A fresh agent container for new work while `running` finish on the old
// one, for a reason other than changed workflows (the doctor's
// restart_worker). A failure throws and is the caller's to report: the
// workflows did not fail to load. Changed workflows not applied yet are
// what the fresh container loads, so they count as applied, as in
// applyFlowChanges, instead of starting another container on the next tick.
export async function freshAgent(factory, running) {
  const pending = factory.flowsChanged;
  await factory.workers.refreshAgent(running, { quiet: true });
  if (pending) await workflowsApplied(factory);
}

// Called every tick: goes back to the clone's workflows when they changed,
// and keeps the one issue about a load failure in step.
export async function watchWorkflows(factory) {
  if (await factory.workers.recover(factory.store.state.active)) await readDefs(factory);
  const problems = factory.workers.problems();
  const problem = problems.find((entry) => entry.kind !== "down");
  const record = factory.store.state.workflows_load ?? null;
  if (problem) await reportLoadProblem(factory, problem, record);
  // A worker that is down has not loaded anything: no news either way.
  else if (record && problems.length === 0) await workflowsRecovered(factory, record);
}

async function reportLoadProblem(factory, problem, record) {
  // One report per state of the workflows and of the worker, not one per tick.
  if (record?.tree === problem.tree && record.kind === problem.kind) return;
  const body = describe(factory, problem);
  let issue = loadIssue(factory);
  if (issue && UNSTARTED.includes(issue.state)) {
    await factory.store.update(issue, (draft, op) => {
      draft.body = body;
      draft.plan = body;
      op.say("factory", "comment", "The workflows still do not load; the plan now says what the worker serves and the newest error.");
    });
  } else if (issue) {
    await factory.store.say(issue, "factory", "comment", `The workflows still do not load at ${short(factory.repo.head())}:\n\n${problem.error}`);
  } else {
    // A workflow edit: it skips triage and always waits for a human.
    issue = await factory.store.createIssue({ title: TITLE, body, plan: body, source: "factory", by: "factory", state: "ready", type: "flows", safety: 1, priority: "high", fingerprint: FINGERPRINT, note: "the workflows do not load" });
  }
  factory.store.state.workflows_load = { tree: problem.tree, kind: problem.kind, issue: issue.id, at: new Date().toISOString() };
  await factory.store.saveState();
  const note = {
    fallback: `serving the last good workflows (${short(problem.commit)}); ${issue.id} fixes them`,
    shipped: `serving the shipped workflows for the host defs; ${issue.id} fixes them`,
    reload: `keeping the loaded workflows; ${issue.id} fixes the new ones`,
  }[problem.kind];
  await factory.store.logDispatch({ at: new Date().toISOString(), kind: "control", note, by: "factory" });
  factory.log(`the ${problem.label} could not load the workflows: ${problem.error.split("\n")[0]}; ${note}`);
}

async function workflowsRecovered(factory, record) {
  const issue = record.issue ? factory.store.getIssue(record.issue) : null;
  if (issue && UNSTARTED.includes(issue.state)) {
    await factory.store.transition(issue, "rejected", "factory", "the workflows load again; nothing to fix");
  } else if (issue && !CLOSED_STATES.includes(issue.state)) {
    await factory.store.say(issue, "factory", "comment", `The workflows load again at ${short(factory.repo.head())}.`);
  }
  delete factory.store.state.workflows_load;
  await factory.store.saveState();
  await factory.store.logDispatch({ at: new Date().toISOString(), kind: "control", note: "back on the clone's workflows", by: "factory" });
  factory.log("the workers load the clone's workflows again");
}
