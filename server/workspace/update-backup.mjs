// The backup a release update takes before it moves, and its restore. The
// launcher's update (update.mjs) is the only caller. See docs/updating.md.

import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";

import { csvLine } from "../core/csv.mjs";

export const RECORD = "update.json";
const BACKUP_NAME = /^(\d+)-(\d+)-(\d{8}T\d+Z)(?:-(\d+))?$/;
const DISPATCH = ["at", "kind", "def", "run_id", "issue", "stage", "schedule", "connector", "by", "note"];

let tempSeq = 0;

export function discard(path) {
  rmSync(path, { recursive: true, force: true });
}

export function writeAtomic(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${tempSeq += 1}.tmp`;
  try {
    writeFileSync(temp, data);
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

function stampOf(date) {
  return date.toISOString().replace(/[-:]/g, "").replace(".", "");
}

function schemaOf(stateDir) {
  try {
    const schema = JSON.parse(readFileSync(join(stateDir, "version.json"), "utf8"))?.schema_version;
    if (Number.isInteger(schema) && schema >= 0) return schema;
  } catch {
    // A ledger with no readable version is schema 0, the same as start-up.
  }
  return 0;
}

// The directory of a backup path that stays inside state/backups. A symlink
// that resolves outside, or a name this factory did not write, is refused.
export function backupDir(stateDir, backup) {
  if (typeof backup !== "string" || backup === "") return null;
  let root;
  let resolved;
  try {
    root = realpathSync(join(stateDir, "backups"));
    resolved = realpathSync(backup);
  } catch {
    return null;
  }
  if (!resolved.startsWith(`${root}${sep}`)) return null;
  if (!BACKUP_NAME.test(basename(resolved))) return null;
  return resolved;
}

export function rollbackBackupName(stateDir) {
  try {
    const data = JSON.parse(readFileSync(join(stateDir, RECORD), "utf8"));
    const dir = backupDir(stateDir, data?.backup);
    return dir ? basename(dir) : null;
  } catch {
    return null;
  }
}

export function snapshot({ stateDir, now }) {
  const backups = join(stateDir, "backups");
  mkdirSync(backups, { recursive: true });
  const schema = schemaOf(stateDir);
  const stamp = stampOf(now());
  let name = `${schema}-${schema}-${stamp}`;
  let extra = 2;
  while (existsSync(join(backups, name))) name = `${schema}-${schema}-${stamp}-${extra++}`;
  const dir = join(backups, name);
  mkdirSync(dir);
  const ledger = join(stateDir, "ledger");
  if (existsSync(ledger)) cpSync(ledger, join(dir, "ledger"), { recursive: true, dereference: false });
  else mkdirSync(join(dir, "ledger"));
  const stateFile = join(ledger, "state.json");
  if (existsSync(stateFile)) cpSync(stateFile, join(dir, "state.json"));
  const version = join(stateDir, "version.json");
  if (existsSync(version)) cpSync(version, join(dir, "version.json"));
  const factoryJson = join(stateDir, "clone", ".jaiph", "factory", "factory.json");
  if (existsSync(factoryJson)) cpSync(factoryJson, join(dir, "factory.json"));
  return realpathSync(dir);
}

function replaceDir(dest, src) {
  const parent = dirname(dest);
  const temp = join(parent, `.restore-${process.pid}-${tempSeq += 1}`);
  const aside = `${dest}.aside-${process.pid}-${tempSeq}`;
  cpSync(src, temp, { recursive: true, dereference: false });
  try {
    if (existsSync(dest)) renameSync(dest, aside);
    renameSync(temp, dest);
  } catch (error) {
    if (!existsSync(dest) && existsSync(aside)) renameSync(aside, dest);
    discard(temp);
    throw error;
  }
  discard(aside);
}

function restoreFile(dest, src) {
  if (existsSync(src)) writeAtomic(dest, readFileSync(src));
  else if (existsSync(dest)) rmSync(dest);
}

// Copies the backup back. Reads it and writes elsewhere; the backup is not modified.
export function restoreBackup(stateDir, backup) {
  const dir = backupDir(stateDir, backup);
  if (!dir) throw new Error("the backup path is not a snapshot in the state directory");
  replaceDir(join(stateDir, "ledger"), join(dir, "ledger"));
  const stateFile = join(dir, "state.json");
  if (existsSync(stateFile)) writeAtomic(join(stateDir, "ledger", "state.json"), readFileSync(stateFile));
  restoreFile(join(stateDir, "version.json"), join(dir, "version.json"));
  restoreFile(join(stateDir, "clone", ".jaiph", "factory", "factory.json"), join(dir, "factory.json"));
}

// Whether the ledger is kept in files (ledger/kept-in.mjs owns the record;
// this layer reads it by path). A ledger in a database has no dispatch.csv.
function ledgerInFiles(stateDir) {
  const ledger = join(stateDir, "ledger");
  try {
    return JSON.parse(readFileSync(join(ledger, "kept-in.json"), "utf8")).backend === "files";
  } catch {
    return !existsSync(join(ledger, "ledger.db"));
  }
}

// Activity's note of the rollback, for a ledger kept in files. In a database
// the launcher's own output is the record.
export function noteRollback(stateDir, tag, now) {
  if (!ledgerInFiles(stateDir)) return;
  const file = join(stateDir, "ledger", "dispatch.csv");
  if (!existsSync(file)) writeFileSync(file, csvLine(DISPATCH));
  const note = `rolled back to ${tag} and restored the backup`;
  appendFileSync(file, csvLine([now().toISOString(), "control", "", "", "", "", "", "", "factory", note]));
}
