// Why nothing is running. Read from the state the tick already works on, so
// the status and the Floor say the same thing the scheduler does. Returns
// null when work is running or there is nothing the factory could start.

import { conflictHold, conflictHoldText } from "./conflicts.mjs";
import { CLOSED_STATES } from "./intake.mjs";

// Integrate (approved) may call an agent, so it waits like agent work.
const AGENT_STATES = ["queued", "ready", "built", "approved"];
const LANE_STATES = ["approved"];
// Per-issue waiting (waiting.mjs) is also written onto blocked, lane and
// capacity issues. Those must not count as the factory-level slots reason.
const NOT_SLOT = new Set(["blocked", "capacity", "lane"]);

const list = (ids) => ids.join(", ");
// What waits while a worker is down, by its role.
const WAITS = { all: "No work runs", agent: "Agent work waits", host: "Syncing and landing wait" };

const inTime = (ms) => (ms < 60000 ? `${Math.max(1, Math.ceil(ms / 1000))}s` : `${Math.ceil(ms / 60000)}m`);

// A remote worker tries again with a growing delay; a local one every minute.
const retrying = (problem) => (problem.retry_at
  ? `the factory tries again in ${inTime(Date.parse(problem.retry_at) - Date.now())}.`
  : "the factory tries again every minute.");

// A worker that is down holds what it serves; one on the shipped workflows
// serves only the host defs; a failed agent refresh holds agent work until
// a later try starts it. [code, text] or null.
function workerHold(factory) {
  for (const problem of factory.workers.problems?.() ?? []) {
    if (problem.kind === "down") return ["worker_down", `${problem.error} ${WAITS[problem.role]} until it starts; ${retrying(problem)}`];
    if (problem.kind === "shipped" && problem.role === "all") return ["worker_shipped", "No workflows of this repository load, so the worker serves the shipped ones for syncing and landing only. Agent work waits until the workflows load."];
  }
  const retry = factory.flowsChanged ? factory.refresh : null;
  if (retry) return ["agent_refresh", `The agent worker could not start on the changed workflows, so agent work waits; trying again in ${inTime(retry.next - Date.now())}.`];
  return null;
}

export function idleReason(factory) {
  const issues = factory.store.listIssues();
  const open = issues.filter((issue) => AGENT_STATES.includes(issue.state));
  if (open.length === 0) return null;
  const reason = (code, text) => ({ code, text });
  // What a worker holds comes first, runs in flight included.
  const held = workerHold(factory);
  if (held) return reason(...held);
  if (factory.store.state.active.length > 0) return null;

  if (factory.paused) return reason("paused", "The factory is paused, so no work starts. Resume it to continue.");
  if (factory.workers.restarting) return reason("worker_restarting", "A worker is restarting; work starts again once it is back.");
  // The defs every other step waits for.
  const missing = ["sync", "capacity"].find((def) => factory.missingDefs?.has(def));
  if (missing) return reason("missing_def", factory.missingDefNote(missing));
  const hold = conflictHold(factory, issues);
  if (hold && open.some((issue) => LANE_STATES.includes(issue.state))) {
    return reason("sync_conflict", conflictHoldText(factory, hold));
  }
  const agentWork = open.filter((issue) => AGENT_STATES.includes(issue.state));
  if (agentWork.length === 0) return null;
  if (factory.budget().exhausted) return reason("budget", "The daily agent run budget is used up. Work resumes as runs age out of the last 24 hours, or raise the limit in Settings.");
  const waiting = agentWork.find((issue) => issue.waiting && !NOT_SLOT.has(issue.wait_kind));
  if (waiting) return reason("slots", `${waiting.id} is ${waiting.waiting}.`);
  if (factory.usage().state === "holding") return reason("capacity", "Agent capacity is full; work starts when it frees up.");

  // Only issues waiting on another remain: every startable one is blocked.
  // A submitted patch skips the build and waits for its `after` before Integrate.
  const blocked = agentWork.filter((issue) => (issue.state === "ready" || (issue.state === "approved" && issue.type === "patch")) && issue.after && issue.after !== issue.id);
  if (blocked.length === agentWork.length) {
    const targets = [...new Set(blocked.map((issue) => issue.after))].filter((id) => {
      const target = factory.store.getIssue(id);
      return target && target.state !== "done" && !CLOSED_STATES.includes(target.state);
    });
    if (targets.length > 0) return reason("after", `Waiting for ${list(targets)} to finish before the issues that depend on ${targets.length === 1 ? "it" : "them"} can go on.`);
  }
  return null;
}
