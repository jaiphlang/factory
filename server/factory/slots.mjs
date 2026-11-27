// The agent slots: max_agents runs at once on the agent worker, every one
// usable by any stage. Each tick fills the free slots one start at a time,
// and each start goes to what pickNext (picker.mjs) chooses: priority, then
// stage in turn, then age. Nothing is kept back for one kind of work.

import { ActionError } from "../core/errors.mjs";
import { WorkerBusy } from "../workers/index.mjs";
import { pickNext } from "./picker.mjs";
import { STAGES, stageKey } from "./stages.mjs";
import { noteWaitReasons } from "./waiting.mjs";

// Due schedules that call an agent wait here, by id, until a slot takes
// them. In memory, like the rotation pointer: a restart drops them, and
// their cron brings them back.
export function queueSchedules(factory, due) {
  factory.dueSchedules ??= new Map();
  for (const schedule of due) factory.dueSchedules.set(schedule.id, schedule);
}

// Everything that could take an agent slot now, oldest first. An issue
// waiting for another (`after`), or for a build or an approved patch that
// touches the same files (buildOverlap in overlap.mjs), is not waiting for a
// slot and is left out. `built` is the agent-review queue: a patch right
// after its build. `toIntegrate` is the batch Integrate would take next
// (nextBatch in integrate.mjs), or null.
export function waitingWork(factory, issues, { ready, toIntegrate }) {
  const work = [];
  for (const issue of issues) {
    if (issue.state === "queued") {
      if (!(issue.type === "patch" && factory.refusesSubmitted(issue))) work.push({ stage: "triage", priority: issue.priority, issue });
    } else if (issue.state === "ready") {
      if (ready && !factory.waitingFor(issue) && !factory.buildOverlap?.(issue, issues)) work.push({ stage: "build", priority: issue.priority, issue });
    } else if (issue.state === "built") {
      work.push({ stage: "review", priority: issue.priority, issue });
    }
  }
  if (toIntegrate?.length) work.push({ stage: "check", priority: toIntegrate[0].priority, issue: toIntegrate[0], batch: toIntegrate });
  for (const schedule of factory.dueSchedules?.values() ?? []) {
    const current = factory.schedules().find((entry) => entry.id === schedule.id);
    if (!current?.enabled) factory.dueSchedules.delete(schedule.id);
    else if (!current.running) work.push({ stage: "schedule", schedule: current });
  }
  // Work on a tier with no agent in its limits waits in line, instead of
  // starting and failing on "waiting for capacity" (usage.mjs tierFull).
  return work.filter((item) => !factory.tierFull?.(factory.workTier?.(item.stage, item.issue)));
}

// The runs that hold an agent slot, whatever started them.
function agentRuns(factory) {
  return factory.store.state.active.filter((entry) => entry.role === "agent").map((entry) => ({ stage: entry.stage ?? "", issue: entry.issue }));
}

// Starts one picked item; true when a run started. A due schedule leaves
// the queue only once its run started: a busy worker ends the tick with it
// still queued, and any other refusal is logged once and tried next tick.
async function start(factory, item) {
  if (item.batch) {
    // A batch that cannot start is not tried again on this head: the
    // patch Integrate would take goes alone (nextBatch in integrate.mjs).
    try {
      await factory.startIntegrate(item.batch);
      return true;
    } catch (error) {
      if (error instanceof WorkerBusy) throw error;
      if (item.batch.length > 1) factory.batchOff = factory.repo.head();
      factory.log(`could not start integrate: ${error.message}${item.batch.length > 1 ? "; each patch integrates alone until the next landing" : ""}`);
      return false;
    }
  }
  if (item.stage !== "schedule") {
    await factory.startStage(item.stage, item.issue);
    return item.issue.state === STAGES[stageKey(item.stage)].during;
  }
  const { id } = item.schedule;
  factory.scheduleErrors ??= new Map();
  try {
    await factory.runSchedule(item.schedule, "cron");
  } catch (error) {
    if (!(error instanceof ActionError)) throw error;
    if (factory.scheduleErrors.get(id) !== error.message) factory.log(`schedule ${id}: ${error.message}`);
    factory.scheduleErrors.set(id, error.message);
    return false;
  }
  factory.dueSchedules.delete(id);
  factory.scheduleErrors.delete(id);
  return true;
}

// Fills the free agent slots. The pointer moves only when something
// started. A worker at its limit throws WorkerBusy, which ends the tick.
// When work still waits, each waiting issue keeps one note that says why.
export async function fillSlots(factory, issues, { ready = true, toIntegrate = null } = {}) {
  const work = waitingWork(factory, issues, { ready, toIntegrate });
  const running = agentRuns(factory);
  const limits = { slots: factory.config.maxConcurrent, builds: factory.policy.max_parallel_builds, lane: factory.laneBusy() };
  const tried = new Set();
  while (!factory.budget().exhausted) {
    const next = pickNext(work.filter((item) => !tried.has(item)), running, factory.rotation ?? 0, limits);
    if (!next) break;
    tried.add(next.item);
    if (!(await start(factory, next.item))) continue;
    factory.rotation = next.pointer;
    running.push({ stage: next.item.stage, issue: next.item.issue?.id });
    if (stageKey(next.item.stage) === "check") limits.lane = true;
  }
  noteWaitReasons(factory, issues);
}

// What Settings shows about the slots: the effective number, the saved
// one, whether FACTORY_MAX_CONCURRENT overrides it, and warnings.
export function agentSlots(factory) {
  const max = factory.config.maxConcurrent;
  const saved = factory.policy.max_agents;
  const override = factory.config.maxAgentsFromEnv ? `Set by FACTORY_MAX_CONCURRENT=${max}; the saved ${saved} is not used` : "";
  return {
    max,
    saved,
    text: `${max} agent${max === 1 ? "" : "s"}, shared by priority, then stage in turn, then age`,
    note: override || (saved !== max ? `Changes to ${saved} after a restart` : ""),
    builds_warning: factory.policy.max_parallel_builds > max ? `Above the ${max} agents: at most ${max} build at once` : "",
  };
}
