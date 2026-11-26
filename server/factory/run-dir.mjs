// Which run directory is the run the factory dispatched. An agent's nested
// `jaiph run` inherits the run id and writes a journal of its own under
// the same id, so the id alone can name several directories. The worker
// reports the dispatched run's directory (run_dir); it is kept on the active
// entry as `key`, and settling, the watchdog and the doctor read that one.
// An entry without it (one saved before, or a worker that has not reported
// it yet) falls back to the lookup by id (RunsReader.keyForRunId), which
// prefers the served entry's run of the def.

// The run key of `runId`. `entry` is its active entry, found when not given;
// a settled run passes its worker record with the entry's key.
export function runKey(factory, runId, entry = factory.store?.state?.active?.find((item) => item.run_id === runId)) {
  return factory.runs.keyForRunId(runId, { key: entry?.key ?? null, def: entry?.def ?? "" });
}

// The key of the directory a worker reported for `run`, or null.
export function reportedKey(factory, run) {
  return run?.run_dir ? factory.runs.keyOfDir(run.run_dir) : null;
}

// Keeps the directory the worker reported on the active entry, once.
export function noteRunDir(factory, entry, run) {
  if (entry.key) return;
  const key = reportedKey(factory, run);
  if (!key) return;
  entry.key = key;
  factory.store.saveState();
}

// Re-exported so settle.mjs can import this module in place of ship.mjs
// and stay within the import cap.
export { isShipDef } from "./ship.mjs";
