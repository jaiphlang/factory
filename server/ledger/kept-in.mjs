// Which backend holds a ledger, recorded in the ledger's folder as
// kept-in.json (docs/ledger.md#moving-a-ledger-between-backends). A database
// that reads in a ledger of files leaves the files where they were, and a
// move leaves the old copy behind; without this record a factory started
// with another FACTORY_LEDGER would quietly run on that stale copy.
//
// A folder with no record is kept in files, unless it holds a ledger.db,
// which an earlier SQLite ledger wrote before this record existed.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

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
