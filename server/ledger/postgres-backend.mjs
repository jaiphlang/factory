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
//
// Every write is a transaction that also leaves a token in writes. When the
// connection drops as COMMIT is sent, the reply is lost but the commit may
// have happened; the token, looked up on a new connection, settles which
// (settle). Tokens older than a day are removed at open.

import { createHash, randomUUID } from "node:crypto";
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

// How a factory's connections are named on the server, so a move can see
// one still connected to the schema (move.mjs), wherever it runs.
export const applicationName = (schema) => `jaiph-factory:${schema}`.slice(0, 63);

// How long a write whose COMMIT reply was lost waits for the server to say
// whether it was kept: about five minutes, so a restarted server answers.
const SETTLE_WAITS = [0, 1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 60_000, 60_000, 60_000, 60_000];

// An error the server sent about the statement means the transaction was
// rolled back. Anything else on COMMIT (a dropped connection, a terminated
// backend: SQLSTATE classes 08 and 57) leaves it unknown.
const rolledBack = (error) => /^[0-9A-Z]{5}$/.test(String(error.code ?? "")) && !/^(08|57)/.test(error.code);
const pause = (ms) => new Promise((done) => setTimeout(done, ms));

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
    const backend = new PostgresBackend(dir, new pg.Pool({ connectionString: env.FACTORY_LEDGER_URL, ...POOL, application_name: applicationName(schemaName(dir, env)) }), schemaName(dir, env));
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
    this.settleWaits = SETTLE_WAITS;
    // A write whose outcome could not be learned, and whether it was kept.
    this.unsettled = null;
    this.stale = null;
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
      CREATE TABLE IF NOT EXISTS ${this.table("writes")} (token text PRIMARY KEY, at timestamptz NOT NULL DEFAULT now());
    `);
    await this.query(`DELETE FROM ${this.table("writes")} WHERE at < now() - interval '1 day'`);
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
    await this.settleEarlier();
    const token = randomUUID();
    const client = await this.pool.connect();
    const dropped = () => {};
    client.on("error", dropped);
    let failed;
    let committing = false;
    try {
      await client.query("BEGIN");
      await work(client);
      await client.query(`INSERT INTO ${this.table("writes")} (token) VALUES ($1)`, [token]);
      committing = true;
      await client.query("COMMIT");
    } catch (error) {
      failed = error;
      if (!committing) await client.query("ROLLBACK").catch(() => {});
    } finally {
      client.off("error", dropped);
      client.release(failed);
    }
    if (!failed) return;
    if (committing && !rolledBack(failed) && (await this.settle(token, failed))) return;
    throw failed;
  }

  // Whether the write that left `token` was kept, asked on a new connection
  // until the server answers. A write never settled is remembered: the next
  // write asks again first (settleEarlier).
  async settle(token, error) {
    for (const wait of this.settleWaits) {
      await pause(wait);
      let found;
      try {
        found = await this.pool.query(`SELECT 1 FROM ${this.table("writes")} WHERE token = $1`, [token]);
      } catch {
        continue;
      }
      if (found.rows.length) console.warn("ledger: the Postgres connection dropped as a write was committed; the write was kept");
      return found.rows.length > 0;
    }
    this.unsettled = token;
    throw new Error("the Postgres connection dropped as a write was committed, and the server has not answered since, so whether the write was kept is not known yet", { cause: error });
  }

  // A write reported as failed that the server did keep leaves the factory's
  // memory behind the ledger: every later write is refused until a restart
  // reads the ledger again.
  async settleEarlier() {
    if (this.stale) throw this.stale;
    if (!this.unsettled) return;
    const found = await this.pool.query(`SELECT 1 FROM ${this.table("writes")} WHERE token = $1`, [this.unsettled]);
    this.unsettled = null;
    if (!found.rows.length) return;
    this.stale = new Error("a write the factory reported as failed was kept by Postgres, so the factory's copy of the ledger is behind: restart the factory to read it again; no write is made until then");
    console.error(`ledger: ${this.stale.message}`);
    throw this.stale;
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

  appendDispatch(row) {
    return this.transaction((client) => this.insert(client, "dispatch", row));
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

  writeState(state) {
    return this.transaction((client) => this.putState(client, state));
  }

  putPatch(id, text) {
    return this.transaction((client) => client.query(`INSERT INTO ${this.table("patches")} (id, text) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET text = excluded.text`, [id, String(text)]));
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
    await this.transaction((client) => client.query(`INSERT INTO ${this.table("attachments")} (name, bytes) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING`, [name, bytes]));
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

  // One connection for a command run while the factory is stopped (move.mjs,
  // set-aside.mjs), closed after `work`.
  static async withClient(env, work) {
    const pg = await loadPg();
    const client = new pg.Client({ connectionString: env.FACTORY_LEDGER_URL, connectionTimeoutMillis: POOL.connectionTimeoutMillis });
    client.on("error", () => {});
    await client.connect();
    try {
      return await work(client);
    } finally {
      await client.end();
    }
  }

  // Renames this ledger's schema out of the way, for a ledger moved in
  // (move.mjs). Returns the new name, or "" when there was no schema.
  static setAside(dir, env, suffix) {
    const schema = schemaName(dir, env);
    return PostgresBackend.withClient(env, async (client) => {
      const found = await client.query("SELECT 1 FROM information_schema.schemata WHERE schema_name = $1", [schema]);
      if (!found.rows.length) return "";
      const aside = `${schema.slice(0, 63 - suffix.length - 1)}_${suffix}`;
      await client.query(`ALTER SCHEMA "${schema}" RENAME TO "${aside}"`);
      return aside;
    });
  }

  // How many other connections a factory on this ledger's schema holds,
  // from any machine (applicationName).
  static otherSessions(dir, env) {
    return PostgresBackend.withClient(env, async (client) => {
      const found = await client.query("SELECT count(*) AS n FROM pg_stat_activity WHERE application_name = $1 AND pid <> pg_backend_pid()", [applicationName(schemaName(dir, env))]);
      return Number(found.rows[0].n);
    });
  }

  // The schemas setAside renamed this ledger's out to, oldest first.
  static setAsideSchemas(dir, env) {
    const schema = schemaName(dir, env);
    return PostgresBackend.withClient(env, async (client) => {
      const found = await client.query("SELECT schema_name AS name FROM information_schema.schemata ORDER BY schema_name");
      return found.rows.map((row) => row.name).filter((name) => {
        const match = /^(.+)_(before|moved)_(\d{14})$/.exec(name);
        return match && schema.startsWith(match[1]) && match[1].length >= Math.min(schema.length, 63 - match[2].length - 16);
      }).sort((one, two) => one.slice(-14).localeCompare(two.slice(-14)));
    });
  }

  static dropSchema(env, name) {
    return PostgresBackend.withClient(env, (client) => client.query(`DROP SCHEMA "${name.replace(/"/g, "")}" CASCADE`));
  }

  close() {
    return this.pool.end();
  }
}
