// The ledger in one SQLite file, ledger.db in the ledger's directory
// (docs/ledger-store.md). It answers the calls file-backend.mjs lists. An
// issue and its new log rows are written in one transaction, so a crash
// leaves both or neither. Node's own SQLite (node:sqlite, Node 22.5 or later)
// is loaded only when this backend is chosen: FACTORY_LEDGER=sqlite.
//
// The first open of a folder that holds a ledger of files reads it in, then
// sets the files aside (kept-in.mjs), so nothing reads a stale copy. Patches
// and attachments live in the database; a caller that needs a file gets one
// written under cache/.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { ATTACHMENT_NAME } from "../core/attachments.mjs";
import { COLUMNS, FileBackend } from "./file-backend.mjs";
import { assertLedgerOpen, CURRENT_SCHEMA, inspectLedger, writeVersion } from "./guard.mjs";
import { FILES, recordKeptIn, setAsideFiles, stampOf } from "./kept-in.mjs";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS issues (id TEXT PRIMARY KEY, doc TEXT NOT NULL, stamp TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS history (seq INTEGER PRIMARY KEY, ${COLUMNS.history.map((column) => `"${column}" TEXT`).join(", ")});
CREATE TABLE IF NOT EXISTS runs (seq INTEGER PRIMARY KEY, ${COLUMNS.runs.map((column) => `"${column}" TEXT`).join(", ")});
CREATE TABLE IF NOT EXISTS dispatch (seq INTEGER PRIMARY KEY, ${COLUMNS.dispatch.map((column) => `"${column}" TEXT`).join(", ")});
CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK (id = 1), doc TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS patches (id TEXT PRIMARY KEY, text TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS attachments (name TEXT PRIMARY KEY, bytes BLOB NOT NULL);
`;

function sqlite() {
  const module = process.getBuiltinModule?.("node:sqlite");
  if (!module?.DatabaseSync) throw new Error("the SQLite ledger needs Node 22.5 or later (node:sqlite); unset FACTORY_LEDGER to keep the ledger in files");
  return module;
}

// A stored row as the log reads it: every column as text.
const asRow = (row, columns) => Object.fromEntries(columns.map((column) => [column, row[column] ?? ""]));

export class SqliteBackend {
  constructor(dir, options = {}) {
    const found = assertLedgerOpen(dir, options);
    this.dir = dir;
    for (const sub of ["", "inbox", "inbox/processed", "cache"]) mkdirSync(join(dir, sub), { recursive: true });
    const file = join(dir, "ledger.db");
    const fresh = !existsSync(file);
    this.db = new (sqlite().DatabaseSync)(file);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
    this.db.exec(SCHEMA);
    this.writes = 0;
    if (fresh && !options.noImport && existsSync(join(dir, "issues"))) this.importFiles(options);
    if (found.fresh) writeVersion(found.versionPath, { schema_version: CURRENT_SCHEMA, factory_version: options.factoryVersion ?? "" });
  }

  // Reads a ledger of files into the database once, in one transaction, and
  // records that the database holds it before setting the files aside.
  // Only one at the current schema: the migrations edit files (state.json),
  // so an older ledger is started once on files to migrate it first.
  importFiles(options) {
    const found = inspectLedger(this.dir);
    if (found.schema !== CURRENT_SCHEMA) {
      this.db.close();
      rmSync(join(this.dir, "ledger.db"), { force: true });
      throw new Error(`the ledger's files are at schema ${found.schema}, not ${CURRENT_SCHEMA}: start once with FACTORY_LEDGER=files to migrate them, then switch to sqlite`);
    }
    const files = new FileBackend(this.dir, options);
    const loaded = files.load();
    this.transaction(() => {
      for (const issue of loaded.issues) this.putIssue({ ...issue, history: [], runs: [] });
      for (const name of ["history", "runs", "dispatch"]) for (const row of loaded[name]) this.insert(name, row);
      if (loaded.state) this.writeState(loaded.state);
      for (const issue of loaded.issues) {
        const text = files.readPatch(issue.id);
        if (text !== null) this.putPatch(issue.id, text);
      }
      for (const name of files.attachmentNames()) this.putAttachment(name, files.readAttachment(name));
    });
    recordKeptIn(this.dir, { backend: "sqlite" });
    setAsideFiles(this.dir, FILES, `${stampOf()}-files-read-in`);
  }

  transaction(work) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      work();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  insert(name, row) {
    const columns = COLUMNS[name];
    this.db.prepare(`INSERT INTO ${name} (${columns.map((column) => `"${column}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`)
      .run(...columns.map((column) => (row[column] === undefined || row[column] === null ? "" : String(row[column]))));
  }

  putIssue(issue) {
    const { history: _history, runs: _runs, ...stored } = issue;
    this.writes += 1;
    this.db.prepare("INSERT INTO issues (id, doc, stamp) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET doc = excluded.doc, stamp = excluded.stamp")
      .run(issue.id, JSON.stringify(stored), `${issue.updated_at ?? ""}#${this.writes}`);
  }

  load() {
    const state = this.db.prepare("SELECT doc FROM state WHERE id = 1").get();
    return {
      issues: this.db.prepare("SELECT doc FROM issues ORDER BY id").all().map((row) => ({ ...JSON.parse(row.doc), history: [], runs: [] })),
      history: this.readLog("history"),
      runs: this.readLog("runs"),
      dispatch: this.readLog("dispatch"),
      state: state ? JSON.parse(state.doc) : null,
    };
  }

  // The issue and its new log rows together, or neither.
  writeIssue(issue, { history = [], runs = [] } = {}) {
    this.transaction(() => {
      this.putIssue(issue);
      for (const row of history) this.insert("history", row);
      for (const row of runs) this.insert("runs", row);
    });
  }

  appendDispatch(row) {
    this.insert("dispatch", row);
  }

  appendRows(name, rows) {
    if (!COLUMNS[name]) throw new Error(`no such ledger log: ${name}`);
    this.transaction(() => rows.forEach((row) => this.insert(name, row)));
  }

  readLog(name) {
    const columns = COLUMNS[name];
    if (!columns) throw new Error(`no such ledger log: ${name}`);
    return this.db.prepare(`SELECT * FROM ${name} ORDER BY seq`).all().map((row) => asRow(row, columns));
  }

  writeState(state) {
    this.db.prepare("INSERT INTO state (id, doc) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET doc = excluded.doc").run(JSON.stringify(state));
  }

  readIssue(id) {
    const row = this.db.prepare("SELECT doc FROM issues WHERE id = ?").get(id);
    if (!row) throw new Error(`no such issue: ${id}`);
    return { ...JSON.parse(row.doc), history: [], runs: [] };
  }

  stampOf(id) {
    return this.db.prepare("SELECT stamp FROM issues WHERE id = ?").get(id)?.stamp ?? "";
  }

  issueStamps() {
    return this.db.prepare("SELECT id, stamp FROM issues ORDER BY id").all().map((row) => ({ id: row.id, stamp: row.stamp }));
  }

  // A file for a caller that hands the patch on as one, written from the database.
  patchPath(id) {
    const text = this.readPatch(id);
    if (text === null) return null;
    const path = join(this.dir, "cache", `${id}.patch`);
    writeFileSync(path, text);
    return path;
  }

  putPatch(id, text) {
    this.db.prepare("INSERT INTO patches (id, text) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET text = excluded.text").run(id, String(text));
  }

  readPatch(id) {
    return this.db.prepare("SELECT text FROM patches WHERE id = ?").get(id)?.text ?? null;
  }

  // The same bytes get the same name, so an existing one is kept.
  putAttachment(name, bytes) {
    this.db.prepare("INSERT INTO attachments (name, bytes) VALUES (?, ?) ON CONFLICT(name) DO NOTHING").run(name, bytes);
  }

  attachmentPath(name) {
    if (!ATTACHMENT_NAME.test(name)) return null;
    const row = this.db.prepare("SELECT bytes FROM attachments WHERE name = ?").get(name);
    if (!row) return null;
    const path = join(this.dir, "cache", name);
    if (!existsSync(path) || readFileSync(path).length !== row.bytes.length) writeFileSync(path, row.bytes);
    return path;
  }

  attachmentNames() {
    return this.db.prepare("SELECT name FROM attachments ORDER BY name").all().map((row) => row.name);
  }

  readAttachment(name) {
    const row = this.db.prepare("SELECT bytes FROM attachments WHERE name = ?").get(name);
    return row ? Buffer.from(row.bytes) : null;
  }

  close() {
    this.db.close();
  }
}
