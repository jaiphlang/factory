// The run archive's clock and its keep set. At start, before any worker
// reads the runs directory, and then daily, old runs move to the archive
// (server/workspace/archive.mjs); a move that moved something is one entry
// in Activity. The cap's compressing and deleting run after the move, off
// the start path. One pass at a time: a day is never compressed while a
// run moves into it.

import { shipRunsDir } from "../core/ship-env.mjs";
import { retainShipRuns } from "../core/ship-runs.mjs";
import { CLOSED_STATES } from "./intake.mjs";

export const ARCHIVE_EVERY_MS = 24 * 60 * 60 * 1000;

// The runs that stay where they are whatever their age: those in flight,
// those of an open issue, and the last run of each schedule.
export function keptRunIds(factory) {
  const { store } = factory;
  const keep = new Set(store.state.active.map((entry) => entry.run_id));
  for (const issue of store.listIssues()) {
    if (!CLOSED_STATES.includes(issue.state)) for (const run of issue.runs) keep.add(run.run_id);
  }
  // Each schedule's last run, from the whole dispatch log.
  let last = store.scheduleRuns?.();
  if (!last) {
    last = new Map();
    for (const entry of store.dispatches()) if (entry.schedule && entry.run_id) last.set(entry.schedule, entry.run_id);
  }
  for (const saved of Object.values(store.state.schedules ?? {})) if (saved?.last?.run_id) keep.add(saved.last.run_id);
  for (const runId of last.values()) keep.add(runId);
  keep.delete("");
  return keep;
}

function serial(factory, work) {
  const next = (factory.archiveChain ?? Promise.resolve()).then(work);
  factory.archiveChain = next.catch(() => {});
  return next;
}

async function say(factory, note) {
  await factory.store.logDispatch({ at: new Date().toISOString(), kind: "archive", by: "factory", note });
  factory.log(note);
}

// Redacts ship journals and removes those past the retention age. Quiet when
// nothing is old enough to remove.
function retainShip(factory, now) {
  if (!factory.config?.stateDir) return;
  const days = factory.config.retention?.days ?? 14;
  try {
    const { removed } = retainShipRuns(shipRunsDir(factory.config.stateDir), { values: factory.config.shipSecrets ?? [], now, days });
    if (removed) factory.log(`removed ${removed} ship run${removed === 1 ? "" : "s"} older than ${days} days`);
  } catch (error) {
    factory.log(`could not retain ship runs: ${error.message}`);
  }
}

// Moves the runs past the retention time. { count, bytes, note }, or null
// when there is no archive or the pass failed.
export function archiveRuns(factory, now = Date.now()) {
  const archive = factory.runs.archive;
  if (!archive) {
    retainShip(factory, now);
    return Promise.resolve(null);
  }
  return serial(factory, async () => {
    retainShip(factory, now);
    try {
      await archive.clearCache();
      const moved = await archive.move({ now, days: factory.config.retention.days, keep: keptRunIds(factory) });
      if (moved.count) await say(factory, moved.note);
      return moved;
    } catch (error) {
      factory.log(`could not archive old runs: ${error.message}`);
      return null;
    }
  });
}

// Brings the archive under run_archive_max_gb, when set. The steps taken.
export function shrinkArchive(factory) {
  const archive = factory.runs.archive;
  const { maxBytes, allowDelete } = factory.config.retention;
  if (!archive || !maxBytes) return Promise.resolve([]);
  return serial(factory, async () => {
    const steps = await archive.shrink({ maxBytes, allowDelete }).catch((error) => {
      factory.log(`could not bring the archive under its cap: ${error.message}`);
      return [];
    });
    for (const step of steps) {
      if (step.kind === "delete") await say(factory, `deleted the archived runs of ${step.date}: the archive is over run_archive_max_gb and run_archive_delete is on`);
      else factory.log(`compressed the archived runs of ${step.date}`);
    }
    return steps;
  });
}
