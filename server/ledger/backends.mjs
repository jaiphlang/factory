// Which backend keeps the ledger: FACTORY_LEDGER names it, files by default
// (docs/ledger-store.md). Also what the store needs from the file backend.
// Files and SQLite answer at once; Postgres answers later, so a store on it
// is opened with Store.open (openBackendLater).

import { COLUMNS, CURRENT_SCHEMA, FileBackend, inspectLedger, refuseNewer, versionPath, writeVersion } from "./file-backend.mjs";
import { PostgresBackend } from "./postgres-backend.mjs";
import { SqliteBackend } from "./sqlite-backend.mjs";

export { COLUMNS, CURRENT_SCHEMA, FileBackend, inspectLedger, PostgresBackend, refuseNewer, SqliteBackend, versionPath, writeVersion };

const KINDS = { files: FileBackend, sqlite: SqliteBackend, postgres: PostgresBackend };
const LATER = new Set(["postgres"]);

export function ledgerKind(env = process.env) {
  const kind = String(env.FACTORY_LEDGER ?? "").trim() || "files";
  if (!KINDS[kind]) throw new Error(`FACTORY_LEDGER is "${kind}"; it must be one of ${Object.keys(KINDS).join(", ")}`);
  return kind;
}

export function openBackend(dir, options = {}) {
  const kind = ledgerKind(options.env);
  if (LATER.has(kind)) throw new Error(`a ${kind} ledger answers later: open it with Store.open`);
  return new KINDS[kind](dir, options);
}

export async function openBackendLater(dir, options = {}) {
  const kind = ledgerKind(options.env);
  return LATER.has(kind) ? KINDS[kind].open(dir, options) : new KINDS[kind](dir, options);
}
