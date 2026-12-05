// Which backend keeps the ledger (docs/ledger-store.md): the one the
// ledger's folder records (kept-in.mjs), files by default; FACTORY_LEDGER may
// name it and is refused when it names another. Also what the store needs from
// the file backend. Files and SQLite answer at once; Postgres answers later,
// so a store on it is opened with Store.open (openBackendLater).

import { COLUMNS, CURRENT_SCHEMA, FileBackend, inspectLedger, refuseNewer, versionPath, writeVersion } from "./file-backend.mjs";
import { holdLedger } from "./in-use.mjs";
import { chooseBackend, keptIn, recordKeptIn } from "./kept-in.mjs";
import { PostgresBackend, schemaName } from "./postgres-backend.mjs";
import { SqliteBackend } from "./sqlite-backend.mjs";

export { COLUMNS, CURRENT_SCHEMA, FileBackend, inspectLedger, PostgresBackend, refuseNewer, SqliteBackend, versionPath, writeVersion };

const KINDS = { files: FileBackend, sqlite: SqliteBackend, postgres: PostgresBackend };
const LATER = new Set(["postgres"]);

// FACTORY_LEDGER as set, or "" when it is not.
export function wantedKind(env = process.env) {
  const kind = String(env.FACTORY_LEDGER ?? "").trim();
  if (kind && !KINDS[kind]) throw new Error(`FACTORY_LEDGER is "${kind}"; it must be one of ${Object.keys(KINDS).join(", ")}`);
  return kind;
}

export function ledgerKind(dir, env = process.env) {
  return chooseBackend(dir, wantedKind(env));
}

// A database records that it holds the ledger once it opens; a Postgres
// ledger records its schema too, so a changed FACTORY_LEDGER_SCHEMA does not
// start an empty one.
function where(dir, kind, env) {
  if (kind !== "postgres") return { backend: kind };
  const schema = schemaName(dir, env);
  const kept = keptIn(dir);
  if (kept.backend === "postgres" && kept.schema && kept.schema !== schema) {
    throw new Error(`this ledger is kept in the Postgres schema ${kept.schema}, but FACTORY_LEDGER_SCHEMA names ${schema}: set it back, or unset it if ${kept.schema} was named after the ledger's folder`);
  }
  return { backend: kind, schema };
}

// The process that opens a ledger records that it uses it (in-use.mjs).
function opened(dir, kind, record, backend) {
  if (kind !== "files") recordKeptIn(dir, record);
  holdLedger(backend.dir ?? dir);
  return backend;
}

export function openBackend(dir, options = {}) {
  const env = options.env ?? process.env;
  const kind = ledgerKind(dir, env);
  if (LATER.has(kind)) throw new Error(`a ${kind} ledger answers later: open it with Store.open`);
  return opened(dir, kind, where(dir, kind, env), new KINDS[kind](dir, options));
}

export async function openBackendLater(dir, options = {}) {
  const env = options.env ?? process.env;
  const kind = ledgerKind(dir, env);
  const record = where(dir, kind, env);
  return opened(dir, kind, record, LATER.has(kind) ? await KINDS[kind].open(dir, options) : new KINDS[kind](dir, options));
}
