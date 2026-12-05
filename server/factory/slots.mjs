// The agent slots: max_agents runs at once on the agent worker, every one
// usable by any stage. Each tick fills the free slots one start at a time,
// and each start goes to what the scheduler (scheduler.mjs) chooses: priority,
// then stage in turn, then age. Nothing is kept back for one kind of work.

import { ActionError } from "../core/errors.mjs";
import { WorkerBusy } from "../workers/index.mjs";
import { schedule, waiting } from "./scheduler.mjs";
import { gatherState } from "./schedule/state.mjs";
import { pausedStarts, pruneStartFailures, sharedStartFailure, startFailed, startSucceeded } from "./start-failures.mjs";
import { STAGES, stageKey } from "./stages.mjs";
import { noteWaitReasons } from "./waiting.mjs";

// Due schedules that call an agent wait here, by id, until a slot takes
// them. In memory, like the rotation pointer: a restart drops them, and
// their cron brings them back.
export function queueSchedules(factory, due) {
  factory.dueSchedules ??= new Map();
  for (const schedule of due) factory.dueSchedules.set(schedule.id, schedule);
}

// The due schedules that still wait for a slot: one that was turned off is
// dropped, one that is running is left queued.
function pruneSchedules(factory) {
  for (const schedule of [...(factory.dueSchedules?.values() ?? [])]) {
    const current = factory.schedules().find((entry) => entry.id === schedule.id);
    if (!current?.enabled) factory.dueSchedules.delete(schedule.id);
  }
}

// An item the scheduler returned, with the issues and schedule it names.
function workItem(factory, issues, start) {
  const byId = (id) => issues.find((issue) => issue.id === id);
  return {
    stage: start.stage,
    priority: start.priority,
    issue: start.issue ? byId(start.issue) : undefined,
    batch: start.batch?.map(byId),
    schedule: start.schedule ? factory.schedules().find((entry) => entry.id === start.schedule) : undefined,
  };
}

// Everything that could take an agent slot now, oldest first, as the
// scheduler sees it (waiting in scheduler.mjs). `toIntegrate` is the batch
// Integrate would take next (nextBatch in integrate.mjs), or null.
export function waitingWork(factory, issues, { ready, toIntegrate }) {
  pruneSchedules(factory);
  const { state } = gatherState(factory, issues, { ready, integrate: toIntegrate });
  return waiting(state).map((start) => workItem(factory, issues, start));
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
    // A start that fails passes the issue over (start-failures.mjs).
    try {
      await factory.startStage(item.stage, item.issue);
    } catch (error) {
      if (error instanceof WorkerBusy) throw error;
      await startFailed(factory, item.stage, item.issue, error);
      return false;
    }
    const started = item.issue.state === STAGES[stageKey(item.stage)].during;
    if (started) startSucceeded(factory, item.stage, item.issue);
    return started;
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

// Fills the free agent slots with what the scheduler says starts next, one
// start at a time: each start changes the state the next is decided on. The
// rotation pointer moves only when something started. A worker at its limit
// throws WorkerBusy, which ends the tick. A stage that fails to start is
// passed over and tried again later (start-failures.mjs); an error several
// issues fail with is thrown once the slots are filled, as a tick error.
// When work still waits, each waiting issue keeps one note that says why.
export async function fillSlots(factory, issues, { ready = true, toIntegrate = null, allowed = null } = {}) {
  pruneSchedules(factory);
  pruneStartFailures(factory, issues);
  const skip = pausedStarts(factory);
  let batch = toIntegrate;
  for (let round = 0; round < 1000; round += 1) {
    const now = Date.now();
    const { state, policy } = gatherState(factory, issues, { ready, allowed, integrate: batch, skip, now });
    const next = schedule(state, policy, now).starts[0];
    if (!next) break;
    const item = workItem(factory, issues, next);
    if (!(await start(factory, item))) {
      skip.push(next.batch ? `check:${next.batch.join(",")}` : `${next.stage}:${next.issue ?? next.schedule}`);
      continue;
    }
    factory.rotation = next.pointer;
    if (next.batch) batch = null;
  }
  await noteWaitReasons(factory, issues);
  const shared = sharedStartFailure(factory);
  if (shared) throw new Error(`could not start work: ${shared}`);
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
