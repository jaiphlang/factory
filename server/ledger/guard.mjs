// Whether a ledger may be opened. A newer schema is refused. An older one is
// refused unless this open is the start-up migration. Nothing is written on
// the way to a refusal.

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { CURRENT_SCHEMA, newerSchemaMessage, olderSchemaMessage, versionUnreadable } from "../core/schema.mjs";

export { CURRENT_SCHEMA };

let tempSeq = 0;

// state/version.json sits beside ledger/. A ledger opened by a path that is
// not named "ledger" (a test, a tool) keeps the same file inside that directory.
export function versionPath(ledgerDir) {
  if (basename(ledgerDir) === "ledger") return join(dirname(ledgerDir), "version.json");
  return join(ledgerDir, "version.json");
}

export function writeVersion(path, { schema_version, factory_version }) {
  mkdirSync(dirname(path), { recursive: true });
  const text = `${JSON.stringify({ schema_version, factory_version }, null, 2)}\n`;
  const temp = `${path}.${process.pid}.${tempSeq += 1}.tmp`;
  writeFileSync(temp, text);
  renameSync(temp, path);
}

function readVersion(file) {
  let data;
  try {
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return { error: versionUnreadable(file) };
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return { error: versionUnreadable(file) };
  const schema = data.schema_version;
  if (!Number.isInteger(schema) || schema < 0) return { error: versionUnreadable(file) };
  if (data.factory_version !== undefined && typeof data.factory_version !== "string") return { error: versionUnreadable(file) };
  return { schema, factoryVersion: typeof data.factory_version === "string" ? data.factory_version : "" };
}

function nonEmpty(dir, skip = () => false) {
  if (!existsSync(dir)) return false;
  return readdirSync(dir).some((name) => !skip(name));
}

function csvHasRows(file) {
  if (!existsSync(file)) return false;
  const lines = readFileSync(file, "utf8").split("\n").filter((line) => line.length > 0);
  return lines.length > 1;
}

// Data other than the header row of an empty log. A missing directory is empty.
function ledgerHasData(ledgerDir) {
  if (!existsSync(ledgerDir)) return false;
  if (nonEmpty(join(ledgerDir, "issues"), (name) => !name.endsWith(".md"))) return true;
  if (existsSync(join(ledgerDir, "state.json"))) return true;
  for (const name of ["history.csv", "runs.csv", "dispatch.csv"]) {
    if (csvHasRows(join(ledgerDir, name))) return true;
  }
  if (nonEmpty(join(ledgerDir, "patches"))) return true;
  if (nonEmpty(join(ledgerDir, "attachments"))) return true;
  const inbox = join(ledgerDir, "inbox");
  if (nonEmpty(inbox, (name) => name === "processed")) return true;
  if (nonEmpty(join(inbox, "processed"))) return true;
  return false;
}

// schema is the recorded schema, or 0 when data has no version file, or the
// current schema when the ledger is new and empty (fresh).
export function inspectLedger(ledgerDir) {
  const file = versionPath(ledgerDir);
  if (existsSync(file)) {
    const read = readVersion(file);
    if (read.error) return { schema: null, fresh: false, versionPath: file, error: read.error };
    return { schema: read.schema, fresh: false, versionPath: file, factoryVersion: read.factoryVersion, error: null };
  }
  if (ledgerHasData(ledgerDir)) return { schema: 0, fresh: false, versionPath: file, factoryVersion: "", error: null };
  return { schema: CURRENT_SCHEMA, fresh: true, versionPath: file, factoryVersion: "", error: null };
}

// Throws before the caller creates or rewrites anything. `migrating` allows
// an older schema; a newer schema is refused either way.
export function assertLedgerOpen(ledgerDir, { migrating = false } = {}) {
  const found = inspectLedger(ledgerDir);
  if (found.error) throw new Error(found.error);
  if (found.schema > CURRENT_SCHEMA) throw new Error(newerSchemaMessage(found.schema));
  if (found.schema < CURRENT_SCHEMA && !migrating) throw new Error(olderSchemaMessage(found.schema));
  return found;
}

export function refuseNewer(found) {
  if (found.error) throw new Error(found.error);
  if (found.schema > CURRENT_SCHEMA) throw new Error(newerSchemaMessage(found.schema));
}
