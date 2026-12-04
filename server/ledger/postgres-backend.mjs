// The ledger in Postgres (docs/ledger-store.md), chosen with
// FACTORY_LEDGER=postgres and reached at FACTORY_LEDGER_URL. Every call
// answers later, so the store is opened with Store.open. The `pg` package is
// the factory's one optional dependency, loaded only here.
//
// Each factory keeps its tables in its own schema: FACTORY_LEDGER_SCHEMA, or
// one named after the ledger's directory, so factories sharing a database
// stay apart. An issue and its new log rows are one transaction. The first
// open of an empty schema reads in a ledger of files at the current schema,
// then sets the files aside (kept-in.mjs).
// Attachments are kept in the database and copied to cache/ on this machine,
// where the factory serves and hands them on as files.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { ATTACHMENT_NAME } from "../core/attachments.mjs";
import { COLUMNS, FileBackend } from "./file-backend.mjs";
import { assertLedgerOpen, CURRENT_SCHEMA, inspectLedger, writeVersion } from "./guard.mjs";
import { FILES, recordKeptIn, setAsideFiles, stampOf } from "./kept-in.mjs";

const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

export function schemaName(dir, env = process.env) {
  const named = String(env.FACTORY_LEDGER_SCHEMA ?? "").trim();
  if (named && !SCHEMA_NAME.test(named)) throw new Error(`FACTORY_LEDGER_SCHEMA is "${named}"; use lowercase letters, digits and _, starting with a letter or _`);
  return named || `ledger_${createHash("sha256").update(resolve(dir)).digest("hex").slice(0, 16)}`;
}

async function loadPg() {
  try {
    return (await import("pg")).default;
  } catch {
    throw new Error("FACTORY_LEDGER=postgres needs the pg package: run npm install in the factory's directory");
  }
}

// A lost server fails a write in seconds rather than holding the write queue:
// connecting waits 10 s, a statement 30 s on the server, a reply 60 s here.
const POOL = { max: 4, connectionTimeoutMillis: 10_000, statement_timeout: 30_000, query_timeout: 60_000, keepAlive: true };

const quoted = (columns) => columns.map((column) => `"${column}"`).join(", ");
// The server and database a connection string names, without its password.
function where(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname}`;
  } catch {
    return "FACTORY_LEDGER_URL";
  }
}

const asRow = (row, columns) => Object.fromEntries(columns.map((column) => [column, row[column] ?? ""]));

export class PostgresBackend {
  static async open(dir, options = {}) {
    const env = options.env ?? process.env;
    if (!env.FACTORY_LEDGER_URL) throw new Error("FACTORY_LEDGER=postgres needs FACTORY_LEDGER_URL, a postgres:// connection string");
    const found = assertLedgerOpen(dir, options);
    const pg = await loadPg();
    const backend = new PostgresBackend(dir, new pg.Pool({ connectionString: env.FACTORY_LEDGER_URL, ...POOL }), schemaName(dir, env));
    try {
      await backend.prepare(options);
    } catch (error) {
      await backend.close();
      if (error.code === undefined || !/^(ECONN|ENOTFOUND|EAI_|ETIMEDOUT|28|3D)/.test(String(error.code))) throw error;
      throw new Error(`the Postgres ledger at ${where(env.FACTORY_LEDGER_URL)} could not be opened: ${error.message}`, { cause: error });
    }
    if (found.fresh) writeVersion(found.versionPath, { schema_version: CURRENT_SCHEMA, factory_version: options.factoryVersion ?? "" });
    return backend;
  }

  constructor(dir, pool, schema) {
    this.dir = dir;
    this.pool = pool;
    this.schema = schema;
    // An idle connection that drops (a restarted server, a killed backend) is
    // reported here and replaced on the next query; unheard, it would end the
    // process.
    pool.on("error", (error) => console.warn(`ledger: a Postgres connection dropped while idle: ${error.message}`));
    for (const sub of ["", "inbox", "inbox/processed", "cache"]) mkdirSync(join(dir, sub), { recursive: true });
  }

  table(name) {
    return `"${this.schema}"."${name}"`;
  }

  query(text, values) {
    return this.pool.query(text, values);
  }

  async prepare(options) {
    const columns = (name) => COLUMNS[name].map((column) => `"${column}" text NOT NULL DEFAULT ''`).join(", ");
    await this.query(`CREATE SCHEMA IF NOT EXISTS "${this.schema}"`);
    await this.query(`
      CREATE TABLE IF NOT EXISTS ${this.table("issues")} (id text PRIMARY KEY, doc text NOT NULL);
      CREATE TABLE IF NOT EXISTS ${this.table("history")} (seq bigserial PRIMARY KEY, ${columns("history")});
      CREATE TABLE IF NOT EXISTS ${this.table("runs")} (seq bigserial PRIMARY KEY, ${columns("runs")});
      CREATE TABLE IF NOT EXISTS ${this.table("dispatch")} (seq bigserial PRIMARY KEY, ${columns("dispatch")});
      CREATE TABLE IF NOT EXISTS ${this.table("state")} (id int PRIMARY KEY CHECK (id = 1), doc text NOT NULL);
      CREATE TABLE IF NOT EXISTS ${this.table("patches")} (id text PRIMARY KEY, text text NOT NULL);
      CREATE TABLE IF NOT EXISTS ${this.table("attachments")} (name text PRIMARY KEY, bytes bytea NOT NULL);
    `);
    const used = await this.query(`SELECT (SELECT count(*) FROM ${this.table("issues")}) + (SELECT count(*) FROM ${this.table("dispatch")}) AS n`);
    if (Number(used.rows[0].n) === 0 && !options.noImport && existsSync(join(this.dir, "issues"))) await this.importFiles(options);
    await this.fillCache();
  }

  // Reads a ledger of files at the current schema in, in one transaction.
  async importFiles(options) {
    const found = inspectLedger(this.dir);
    if (found.schema !== CURRENT_SCHEMA) throw new Error(`the ledger's files are at schema ${found.schema}, not ${CURRENT_SCHEMA}: start once with FACTORY_LEDGER=files to migrate them, then switch to postgres`);
    const files = new FileBackend(this.dir, options);
    const loaded = files.load();
    await this.transaction(async (client) => {
      for (const issue of loaded.issues) await this.putIssue(client, issue);
      for (const name of ["history", "runs", "dispatch"]) for (const row of loaded[name]) await this.insert(client, name, row);
      if (loaded.state) await this.putState(client, loaded.state);
      for (const issue of loaded.issues) {
        const text = files.readPatch(issue.id);
        if (text !== null) await client.query(`INSERT INTO ${this.table("patches")} (id, text) VALUES ($1, $2)`, [issue.id, text]);
      }
      for (const name of files.attachmentNames()) {
        await client.query(`INSERT INTO ${this.table("attachments")} (name, bytes) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING`, [name, files.readAttachment(name)]);
      }
    });
    recordKeptIn(this.dir, { backend: "postgres", schema: this.schema });
    setAsideFiles(this.dir, FILES, `${stampOf()}-files-read-in`);
  }

  // A connection the server drops mid-transaction fails the transaction's
  // query; its error event, which the pool only hears on idle connections, is
  // heard here so it cannot end the process. A failed transaction hands its
  // connection back as broken, so the pool opens a new one.
  async transaction(work) {
    const client = await this.pool.connect();
    const dropped = () => {};
    client.on("error", dropped);
    let failed;
    try {
      await client.query("BEGIN");
      await work(client);
      await client.query("COMMIT");
    } catch (error) {
      failed = error;
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.off("error", dropped);
      client.release(failed);
    }
  }

  insert(client, name, row) {
    const columns = COLUMNS[name];
    const values = columns.map((column) => (row[column] === undefined || row[column] === null ? "" : String(row[column])));
    return client.query(`INSERT INTO ${this.table(name)} (${quoted(columns)}) VALUES (${columns.map((_, index) => `$${index + 1}`).join(", ")})`, values);
  }

  putIssue(client, issue) {
    const { history: _history, runs: _runs, ...stored } = issue;
    return client.query(`INSERT INTO ${this.table("issues")} (id, doc) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET doc = excluded.doc`, [issue.id, JSON.stringify(stored)]);
  }

  putState(client, state) {
    return client.query(`INSERT INTO ${this.table("state")} (id, doc) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET doc = excluded.doc`, [JSON.stringify(state)]);
  }

  async load() {
    const [issues, history, runs, dispatch, state] = await Promise.all([
      this.query(`SELECT doc FROM ${this.table("issues")} ORDER BY id`),
      this.readLog("history"),
      this.readLog("runs"),
      this.readLog("dispatch"),
      this.query(`SELECT doc FROM ${this.table("state")} WHERE id = 1`),
    ]);
    return {
      issues: issues.rows.map((row) => ({ ...JSON.parse(row.doc), history: [], runs: [] })),
      history,
      runs,
      dispatch,
      state: state.rows[0] ? JSON.parse(state.rows[0].doc) : null,
    };
  }

  // The issue and its new log rows together, or neither.
  writeIssue(issue, { history = [], runs = [] } = {}) {
    return this.transaction(async (client) => {
      await this.putIssue(client, issue);
      for (const row of history) await this.insert(client, "history", row);
      for (const row of runs) await this.insert(client, "runs", row);
    });
  }

  async appendDispatch(row) {
    await this.insert(this.pool, "dispatch", row);
  }

  // Rows in their order, 500 to a statement, in one transaction.
  async appendRows(name, rows) {
    const columns = COLUMNS[name];
    if (!columns) throw new Error(`no such ledger log: ${name}`);
    await this.transaction(async (client) => {
      for (let start = 0; start < rows.length; start += 500) {
        const batch = rows.slice(start, start + 500);
        const values = batch.flatMap((row) => columns.map((column) => (row[column] === undefined || row[column] === null ? "" : String(row[column]))));
        const places = batch.map((_, index) => `(${columns.map((__, at) => `$${index * columns.length + at + 1}`).join(", ")})`).join(", ");
        await client.query(`INSERT INTO ${this.table(name)} (${quoted(columns)}) VALUES ${places}`, values);
      }
    });
  }

  async readLog(name) {
    const columns = COLUMNS[name];
    if (!columns) throw new Error(`no such ledger log: ${name}`);
    const result = await this.query(`SELECT ${quoted(columns)} FROM ${this.table(name)} ORDER BY seq`);
    return result.rows.map((row) => asRow(row, columns));
  }

  async writeState(state) {
    await this.putState(this.pool, state);
  }

  async putPatch(id, text) {
    await this.query(`INSERT INTO ${this.table("patches")} (id, text) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET text = excluded.text`, [id, String(text)]);
  }

  async readPatch(id) {
    const result = await this.query(`SELECT text FROM ${this.table("patches")} WHERE id = $1`, [id]);
    return result.rows[0]?.text ?? null;
  }

  // No file is kept for a patch; nothing outside the ledger asks for one.
  patchPath() {
    return null;
  }

  async putAttachment(name, bytes) {
    await this.query(`INSERT INTO ${this.table("attachments")} (name, bytes) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING`, [name, bytes]);
    this.cacheFile(name, bytes);
  }

  // Served and handed on as a file: the copy in cache/.
  attachmentPath(name) {
    if (!ATTACHMENT_NAME.test(name)) return null;
    const path = join(this.dir, "cache", name);
    return existsSync(path) ? path : null;
  }

  cacheFile(name, bytes) {
    const path = join(this.dir, "cache", name);
    if (!existsSync(path)) writeFileSync(path, bytes);
  }

  // Copies the attachments this machine does not have yet into cache/.
  async fillCache() {
    const names = await this.query(`SELECT name FROM ${this.table("attachments")}`);
    for (const { name } of names.rows) {
      if (!ATTACHMENT_NAME.test(name) || existsSync(join(this.dir, "cache", name))) continue;
      const row = await this.query(`SELECT bytes FROM ${this.table("attachments")} WHERE name = $1`, [name]);
      this.cacheFile(name, row.rows[0].bytes);
    }
  }

  async attachmentNames() {
    return (await this.query(`SELECT name FROM ${this.table("attachments")} ORDER BY name`)).rows.map((row) => row.name);
  }

  async readAttachment(name) {
    const row = (await this.query(`SELECT bytes FROM ${this.table("attachments")} WHERE name = $1`, [name])).rows[0];
    return row ? row.bytes : null;
  }

  // Renames this ledger's schema out of the way, for a ledger moved in
  // (move.mjs). Returns the new name, or "" when there was no schema.
  static async setAside(dir, env, suffix) {
    const schema = schemaName(dir, env);
    const pg = await loadPg();
    const client = new pg.Client({ connectionString: env.FACTORY_LEDGER_URL, connectionTimeoutMillis: POOL.connectionTimeoutMillis });
    client.on("error", () => {});
    await client.connect();
    try {
      const found = await client.query("SELECT 1 FROM information_schema.schemata WHERE schema_name = $1", [schema]);
      if (!found.rows.length) return "";
      const aside = `${schema.slice(0, 63 - suffix.length - 1)}_${suffix}`;
      await client.query(`ALTER SCHEMA "${schema}" RENAME TO "${aside}"`);
      return aside;
    } finally {
      await client.end();
    }
  }

  close() {
    return this.pool.end();
  }
}
