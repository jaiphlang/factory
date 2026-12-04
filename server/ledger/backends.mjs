// Which backend keeps the ledger: FACTORY_LEDGER names it, files by default
// (docs/ledger-store.md). Also what the store needs from the file backend.

import { COLUMNS, CURRENT_SCHEMA, FileBackend, inspectLedger, refuseNewer, versionPath, writeVersion } from "./file-backend.mjs";
import { SqliteBackend } from "./sqlite-backend.mjs";

export { COLUMNS, CURRENT_SCHEMA, FileBackend, inspectLedger, refuseNewer, SqliteBackend, versionPath, writeVersion };

const KINDS = { files: FileBackend, sqlite: SqliteBackend };

export function ledgerKind(env = process.env) {
  const kind = String(env.FACTORY_LEDGER ?? "").trim() || "files";
  if (!KINDS[kind]) throw new Error(`FACTORY_LEDGER is "${kind}"; it must be one of ${Object.keys(KINDS).join(", ")}`);
  return kind;
}

export function openBackend(dir, options = {}) {
  return new KINDS[ledgerKind(options.env)](dir, options);
}
