// Which backend holds a ledger, recorded in the ledger's folder as
// kept-in.json (docs/ledger.md#moving-a-ledger-between-backends). A database
// that reads in a ledger of files leaves the files where they were, and a
// move leaves the old copy behind; without this record a factory started
// with another FACTORY_LEDGER would quietly run on that stale copy.
//
// A folder with no record is kept in files, unless it holds a ledger.db,
// which an earlier SQLite ledger wrote before this record existed.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export const KEPT_IN = "kept-in.json";

export function keptIn(dir) {
  const file = join(dir, KEPT_IN);
  if (!existsSync(file)) return { backend: existsSync(join(dir, "ledger.db")) ? "sqlite" : "files", recorded: false };
  let data;
  try {
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error(`${file} cannot be read: it should say which backend holds the ledger, as {"backend": "files"}`);
  }
  if (!["files", "sqlite", "postgres"].includes(data?.backend)) throw new Error(`${file} names no backend this factory knows ("${data?.backend}")`);
  return { ...data, recorded: true };
}

// What each local backend keeps in the folder. The drop folder (inbox/), the
// attachment cache (cache/) and this record stay whichever backend holds it.
export const FILES = ["issues", "patches", "attachments", "history.csv", "runs.csv", "dispatch.csv", "state.json", "search-index.json"];
export const SQLITE_FILES = ["ledger.db", "ledger.db-wal", "ledger.db-shm"];

export const stampOf = (now = new Date()) => now.toISOString().replace(/\D/g, "").slice(0, 14);

// Moves those of `names` that are in the folder to set-aside/<label>/ beside
// the ledger (not inside it, so the snapshot at start does not copy them
// again and again). Returns where they went, or "" when none was there.
export const setAsideDir = (dir) => join(basename(dir) === "ledger" ? dirname(dir) : dir, "set-aside");

export function setAsideFiles(dir, names, label) {
  const present = names.filter((name) => existsSync(join(dir, name)));
  if (!present.length) return "";
  let path = join(setAsideDir(dir), label);
  for (let extra = 2; existsSync(path); extra += 1) path = join(setAsideDir(dir), `${label}-${extra}`);
  mkdirSync(path, { recursive: true });
  for (const name of present) renameSync(join(dir, name), join(path, name));
  return path;
}

export function recordKeptIn(dir, record) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, KEPT_IN);
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`);
  renameSync(temp, file);
}

// The backend to open: FACTORY_LEDGER when it is set, else the record. A
// FACTORY_LEDGER that names another backend than the one holding the ledger
// is refused, except that a ledger of files with no record yet may be read
// into a database on its first open, as before the record existed.
export function chooseBackend(dir, wanted) {
  const kept = keptIn(dir);
  if (!wanted || wanted === kept.backend) return kept.backend;
  if (!kept.recorded && kept.backend === "files") return wanted;
  throw new Error(`this ledger is kept in ${kept.backend} (${join(dir, KEPT_IN)}), but FACTORY_LEDGER is ${wanted}: unset FACTORY_LEDGER, or move the ledger with \`jaiph-factory ledger move --to ${wanted}\``);
}
