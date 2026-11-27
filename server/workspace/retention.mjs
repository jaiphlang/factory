// Which runs stay in the runs directory and what the archive does next.
// Pure: the lists come in, decisions go out; archive.mjs does the I/O.
//
// A run stays in place while it is younger than the retention time, has no
// finished marker (running, or never finished), or its id is in `keep` (a
// run in flight, a run of an open issue, the last run of each schedule).

// config.mjs is at the import cap, so these core helpers are re-exported here.
export { heldEnvNames, installShipEnv, validateEnvNames, writeShipEnvNames } from "../core/ship-env.mjs";
export { adoptPolicyKeys, migratePolicy, policyKeyNote } from "../core/policy-keys.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;
export const GB = 1024 ** 3;

export const RETENTION_DEFAULTS = { run_retention_days: 14, run_archive_max_gb: null, run_archive_delete: false };

// How long runs stay in the runs directory, and the archive's cap
// (archive.mjs). Deleting is its own setting, never implied by the cap.
export function validateRetention(raw) {
  const days = raw.run_retention_days ?? RETENTION_DEFAULTS.run_retention_days;
  if (!Number.isInteger(days) || days < 1) throw new Error("run_retention_days must be a positive integer");
  const maxGb = raw.run_archive_max_gb ?? RETENTION_DEFAULTS.run_archive_max_gb;
  if (maxGb !== null && (typeof maxGb !== "number" || !(maxGb > 0) || !Number.isFinite(maxGb))) {
    throw new Error("run_archive_max_gb must be a positive number of gigabytes, or null for no cap");
  }
  const allowDelete = raw.run_archive_delete ?? RETENTION_DEFAULTS.run_archive_delete;
  if (typeof allowDelete !== "boolean") throw new Error("run_archive_delete must be true or false");
  return { days, maxBytes: maxGb === null ? null : Math.round(maxGb * GB), allowDelete };
}

// Whether a run last written at `mtimeMs` is past the retention time.
export function isOld(mtimeMs, { now, days }) {
  return now - mtimeMs >= days * DAY_MS;
}

// runs: [{ date, name, mtimeMs, run_id, finished }]. Returns the runs to
// move, and those kept, each with why.
export function planMoves(runs, { now, days, keep = new Set() }) {
  const move = [];
  const kept = [];
  for (const run of runs) {
    let why = "";
    if (!isOld(run.mtimeMs, { now, days })) why = "recent";
    else if (!run.finished) why = "active";
    else if (run.run_id && keep.has(run.run_id)) why = "linked";
    if (why) kept.push({ ...run, why });
    else move.push(run);
  }
  return { move, keep: kept };
}

// The next step that brings the archive under its cap, or null.
// days: [{ date, bytes, compressed }]. Compressing comes first: the oldest
// day still a directory. Only once every day is compressed, and only with
// `allowDelete`, does the oldest day go.
export function nextArchiveStep(days, { maxBytes, allowDelete = false }) {
  if (!maxBytes) return null;
  const total = days.reduce((sum, day) => sum + day.bytes, 0);
  if (total <= maxBytes) return null;
  const sorted = [...days].sort((a, b) => (a.date < b.date ? -1 : 1));
  const open = sorted.find((day) => !day.compressed);
  if (open) return { kind: "compress", date: open.date };
  if (!allowDelete || !sorted.length) return null;
  return { kind: "delete", date: sorted[0].date };
}

// "3.1 GB", "420 MB", "12 KB".
export function formatBytes(bytes) {
  const units = [["GB", GB], ["MB", 1024 ** 2], ["KB", 1024]];
  for (const [unit, size] of units) {
    if (bytes >= size) return `${(bytes / size).toFixed(bytes >= 10 * size ? 0 : 1)} ${unit}`;
  }
  return `${bytes} bytes`;
}

// The one Activity sentence for a move that moved something.
export function archiveNote(count, days, bytes) {
  return `archived ${count.toLocaleString("en-US")} run${count === 1 ? "" : "s"} older than ${days} day${days === 1 ? "" : "s"}, ${formatBytes(bytes)}`;
}
