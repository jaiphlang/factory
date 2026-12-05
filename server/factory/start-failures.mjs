// Starts that fail. A stage that could not start (startStage threw for a
// reason other than a busy worker) no longer ends the tick: the issue is
// passed over and the next start is tried, so one issue cannot hold the
// whole line. The issue is tried again after a pause that doubles each time
// (BACKOFF_MS up to MAX_BACKOFF_MS). When only this issue fails, with an
// error no other issue shares, for GIVE_UP_MS and at least GIVE_UP_TRIES
// times, it goes to Needs attention with the error. An error several
// issues share is the factory's, not theirs: none of them is parked, and it
// is a tick error (tick-error.mjs) until it stops.
//
// In memory: a restart tries every issue again.

import { LedgerConflict } from "../core/errors.mjs";
import { stageKey, stageLabel } from "./stages.mjs";

export const BACKOFF_MS = 15_000;
export const MAX_BACKOFF_MS = 5 * 60 * 1000;
export const GIVE_UP_MS = 5 * 60 * 1000;
export const GIVE_UP_TRIES = 3;

const failures = (factory) => (factory.startFailures ??= new Map());
const keyOf = (stage, id) => `${stageKey(stage)}:${id}`;
// The same error whatever the numbers in it (ports, pids, run ids).
const shapeOf = (message) => String(message).split("\n")[0].replace(/[0-9a-f]{8,}|\d+/gi, "#").slice(0, 160);

// The starts to pass over now: those still in their pause.
export function pausedStarts(factory, now = Date.now()) {
  return [...failures(factory).entries()].filter(([, failure]) => failure.retryAt > now).map(([key]) => key);
}

// Forgets the failures of issues that are no longer where they failed.
export function pruneStartFailures(factory, issues) {
  const byId = new Map(issues.map((issue) => [issue.id, issue]));
  for (const [key, failure] of failures(factory)) {
    if (byId.get(failure.issue)?.state !== failure.from) failures(factory).delete(key);
  }
}

export function startSucceeded(factory, stage, issue) {
  failures(factory).delete(keyOf(stage, issue.id));
}

// The error several issues are failing to start with, or null.
export function sharedStartFailure(factory) {
  const seen = new Map();
  for (const failure of failures(factory).values()) {
    const ids = seen.get(failure.shape) ?? new Set();
    ids.add(failure.issue);
    seen.set(failure.shape, ids);
    if (ids.size > 1) return failure.message;
  }
  return null;
}

// Records a failed start. A ledger conflict (the issue moved between the
// choice and the claim) is no failure: the next tick decides again. Parks
// the issue when it alone keeps failing. Returns true when it was parked.
export async function startFailed(factory, stage, issue, error, now = Date.now()) {
  if (error instanceof LedgerConflict) return false;
  const key = keyOf(stage, issue.id);
  const message = String(error?.message ?? error).split("\n")[0];
  const before = failures(factory).get(key);
  const tries = (before?.tries ?? 0) + 1;
  const failure = {
    issue: issue.id,
    // The state startStage put the issue back in: where it waits.
    from: factory.store.getIssue(issue.id)?.state ?? issue.state,
    message,
    shape: shapeOf(message),
    since: before?.since ?? now,
    tries,
    retryAt: now + Math.min(MAX_BACKOFF_MS, BACKOFF_MS * 2 ** (tries - 1)),
  };
  failures(factory).set(key, failure);
  if (!before || before.shape !== failure.shape) factory.log(`could not start ${stageLabel(stage)} of ${issue.id}: ${message}; the next issue in line goes first`);
  const alone = sharedStartFailure(factory) === null;
  if (!alone || tries < GIVE_UP_TRIES || now - failure.since < GIVE_UP_MS) return false;
  failures(factory).delete(key);
  const current = factory.store.getIssue(issue.id);
  if (!current || current.state !== failure.from) return false;
  const minutes = Math.round((now - failure.since) / 60000);
  await factory.needsAttention(current, failure.from,
    `The factory could not start the ${stageLabel(stage)} of this issue: ${message}. It tried ${tries} times over ${minutes} minutes and no other issue fails this way, so the cause is likely in this issue. Retry to try again, add a note, or reject it.`,
    `could not start ${stageLabel(stage)}`);
  factory.log(`${issue.id}: could not start ${stageLabel(stage)} ${tries} times over ${minutes} minutes; it waits for a person`);
  return true;
}
