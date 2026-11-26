// Whether a run is printing: the one place the watchdog and the doctor ask.
// A run's output is what its prompt and script steps have written to their
// captures (RunsReader.output). It counts as printed when its size changed
// since the last look, or by the file times when there is no last look (a
// run seen for the first time, or after a restart).
//
// A run whose check waits for a check slot (factory.slots, CheckSlots)
// prints nothing while it waits, by design: it counts as printing then, so
// the wait is never taken for a stall, and its silence counts from the end
// of the wait.
//
// The doctor checks it before anything that kills: a run that printed
// anything in the window before (OUTPUT_WINDOW_MS, two minutes) is left
// alone, whatever else looks wrong.

import { runKey } from "./run-dir.mjs";

export const OUTPUT_WINDOW_MS = 2 * 60000;

// Each run's last look, { bytes, at }, by run id.
const seenOf = (factory) => (factory.outputSeen ??= new Map());
// When each run was last seen waiting for a check slot, by run id.
const waitsOf = (factory) => (factory.slotWaits ??= new Map());

// The note of run `runId` while its check waits for a slot ("waiting for a
// check slot: 2 of 2 in use by I-0001, I-0002"), else "".
export function checkWait(factory, runId, now = Date.now()) {
  const key = factory.slots ? runKey(factory, runId) : null;
  const note = key ? factory.slots.waitNote(key, now) : "";
  if (note) waitsOf(factory).set(runId, now);
  return note;
}

// When run `runId` was last seen waiting for a check slot; null when never.
export function lastWait(factory, runId) {
  return waitsOf(factory).get(runId) ?? null;
}

// When run `runId` last printed or waited for a check slot, in wall
// milliseconds, as of `now`; null when its output cannot be read.
export function lastOutput(factory, runId, now) {
  checkWait(factory, runId, now);
  const waited = lastWait(factory, runId);
  const seen = seenOf(factory);
  const key = runKey(factory, runId);
  const output = key && factory.runs.output ? factory.runs.output(key) : null;
  const last = seen.get(runId);
  if (!output) return last || waited !== null ? Math.max(last?.at ?? -Infinity, waited ?? -Infinity) : null;
  // A file time ahead of `now` (another clock) is taken as `now`.
  let at = Math.max(last?.at ?? -Infinity, Math.min(output.at, now));
  if (last && output.bytes !== last.bytes) at = Math.max(at, now);
  seen.set(runId, { bytes: output.bytes, at });
  return Math.max(at, waited ?? -Infinity);
}

// Whether run `runId` printed anything since `since`.
export function printedSince(factory, runId, since, now) {
  const at = lastOutput(factory, runId, now);
  return at !== null && at >= since;
}

// Forgets the runs no longer in flight (`active`, a Set of run ids).
export function forgetOutput(factory, active) {
  for (const map of [seenOf(factory), waitsOf(factory)]) {
    for (const runId of map.keys()) if (!active.has(runId)) map.delete(runId);
  }
}
