// The ship worker's journals live under state/ship-runs, apart from the runs
// directory agents can read. They are redacted with the ship_env values and
// removed once they are older than the run retention. A run jaiph is still
// writing is left alone.

import { lstatSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";

import { redactRun } from "./ship-env.mjs";

const DATE_DIR = /^\d{4}-\d{2}-\d{2}$/;
const ACTIVE = new Set(["running", "queued", "pending"]);
const DAY_MS = 24 * 60 * 60 * 1000;
// A run with no write for this long is not being appended to.
const IDLE_MS = 90_000;
const MAX_BYTES = 32 * 1024 * 1024;

function contained(root, path) {
  try {
    const real = realpathSync(path);
    return real === root || real.startsWith(root + sep);
  } catch {
    return false;
  }
}

function newest(path) {
  let max = 0;
  const consider = (file) => {
    try {
      const stat = lstatSync(file);
      if (stat.isSymbolicLink()) return;
      max = Math.max(max, stat.mtimeMs);
    } catch {
      // Gone, or not a file we can stat.
    }
  };
  consider(path);
  consider(join(path, "run.json"));
  consider(join(path, "run_summary.jsonl"));
  consider(join(path, "heartbeat"));
  return max;
}

function isFinished(path) {
  try {
    const file = join(path, "run.json");
    const stat = lstatSync(file);
    if (stat.isFile() && !stat.isSymbolicLink()) {
      const status = JSON.parse(readFileSync(file, "utf8")).status;
      if (typeof status === "string" && status) return !ACTIVE.has(status);
    }
  } catch {
    // No record yet, or one that is not JSON.
  }
  try {
    const file = join(path, "run_summary.jsonl");
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) return false;
    const raw = readFileSync(file);
    return raw.subarray(Math.max(0, raw.length - 512)).toString("utf8").includes('"type":"RUN_END"');
  } catch {
    return false;
  }
}

function redactFile(path, values) {
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    return 0;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_BYTES || !stat.size) return 0;
  const raw = readFileSync(path);
  if (raw.includes(0)) return 0;
  const text = raw.toString("utf8");
  const clean = redactRun(text, values);
  if (clean === text) return 0;
  writeFileSync(path, clean);
  return 1;
}

function redactDir(path, root, values) {
  if (!contained(root, path)) return 0;
  let count = 0;
  let entries;
  try {
    entries = readdirSync(path, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = join(path, entry.name);
    if (entry.isDirectory()) count += redactDir(full, root, values);
    else count += redactFile(full, values);
  }
  return count;
}

// Redacts finished and idle runs. Deletes those last written at least `days`
// ago when `days` is set. Returns { redacted, removed }.
export function retainShipRuns(dir, { values = [], now = Date.now(), days = null } = {}) {
  const none = { redacted: 0, removed: 0 };
  if (!dir) return none;
  let rootStat;
  try {
    rootStat = lstatSync(dir);
  } catch {
    return none;
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return none;
  const root = realpathSync(dir);
  let redacted = 0;
  let removed = 0;
  let dates;
  try {
    dates = readdirSync(dir, { withFileTypes: true });
  } catch {
    return none;
  }
  for (const date of dates) {
    if (date.isSymbolicLink() || !date.isDirectory() || !DATE_DIR.test(date.name)) continue;
    const datePath = join(dir, date.name);
    if (!contained(root, datePath)) continue;
    let names;
    try {
      names = readdirSync(datePath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of names) {
      if (entry.isSymbolicLink() || !entry.isDirectory() || entry.name.startsWith(".")) continue;
      const runPath = join(datePath, entry.name);
      if (!contained(root, runPath)) continue;
      const written = newest(runPath);
      const finished = isFinished(runPath);
      if (!finished && now - written < IDLE_MS) continue;
      redacted += redactDir(runPath, root, values);
      if (days != null && written > 0 && now - written >= days * DAY_MS) {
        rmSync(runPath, { recursive: true, force: true });
        removed += 1;
      }
    }
    try {
      if (!readdirSync(datePath).length) rmdirSync(datePath);
    } catch {
      // Still holds a run, or vanished.
    }
  }
  return { redacted, removed };
}
