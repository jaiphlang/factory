// Where the ledger is kept today: a folder of open files (docs/ledger.md).
// The store (index.mjs) holds the ledger in memory and decides what to
// write; a backend only keeps it. Another backend (docs/ledger-store.md)
// answers the same calls, each at once or with a promise (the store awaits
// every one; Store.open awaits load):
//
//   load()                 { issues, history, runs, dispatch, state }: every
//                          issue as stored (without history and runs), the
//                          three logs' rows, and the machine state or null.
//   writeIssue(issue, { history, runs })
//                          writes one issue and appends its new log rows.
//   appendDispatch(row)    appends one dispatch row.
//   readLog(name)          the rows of "history", "runs" or "dispatch".
//   writeState(state)      writes the machine state.
//   issueStamps()          [{ id, stamp }]: what tells the search index an
//                          issue changed since it was read.
//   readIssue(id)          one issue as stored, for the search index.
//   stampOf(id)            the stamp of one issue.
//   putPatch(id, text), readPatch(id), patchPath(id)
//   putAttachment(name, bytes), attachmentPath(name)
//   appendRows(name, rows), attachmentNames(), readAttachment(name)
//                          what moving a ledger between backends reads and
//                          writes (move.mjs): log rows in order, and every
//                          attachment's bytes.
//
// `dir` is the ledger's directory. Every backend has one: the drop folder
// and the search index's cache live there.

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { ATTACHMENT_NAME } from "../core/attachments.mjs";
import { csvLine, parseCsv } from "../core/csv.mjs";
import { CURRENT_SCHEMA, assertLedgerOpen, writeVersion } from "./guard.mjs";
import { parseIssue, serializeIssue } from "./issue-file.mjs";

// The schema version belongs to the folder (guard.mjs).
export { CURRENT_SCHEMA, inspectLedger, refuseNewer, versionPath, writeVersion } from "./guard.mjs";

export const COLUMNS = {
  history: ["at", "issue", "from", "to", "by", "note"],
  runs: ["at", "issue", "run_id", "def", "status"],
  // "connector" is filled only in rows older factories wrote for their connectors.
  dispatch: ["at", "kind", "def", "run_id", "issue", "stage", "schedule", "connector", "by", "note"],
};

function writeAtomic(path, text) {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, text);
  renameSync(temp, path);
}

// A deep copy of plain data whose strings no longer share the text they
// were sliced from.
const copied = (value) => JSON.parse(JSON.stringify(value));

// An append-only CSV log with a fixed header.
class Log {
  constructor(file, columns) {
    this.file = file;
    this.columns = columns;
    if (!existsSync(file)) writeFileSync(file, csvLine(columns));
  }

  read() {
    return parseCsv(readFileSync(this.file, "utf8"));
  }

  append(record) {
    appendFileSync(this.file, csvLine(this.columns.map((column) => record[column])));
  }

  appendAll(records) {
    if (records.length) appendFileSync(this.file, records.map((record) => csvLine(this.columns.map((column) => record[column]))).join(""));
  }
}

export class FileBackend {
  // Refuses a newer or older schema before creating or rewriting anything
  // (guard.mjs). `fresh` is true when this open created the ledger.
  constructor(dir, options = {}) {
    const found = assertLedgerOpen(dir, options);
    this.dir = dir;
    for (const sub of ["", "issues", "patches", "attachments", "inbox", "inbox/processed"]) {
      mkdirSync(join(dir, sub), { recursive: true });
    }
    this.logs = Object.fromEntries(Object.entries(COLUMNS).map(([name, columns]) => [name, new Log(join(dir, `${name}.csv`), columns)]));
    if (found.fresh) writeVersion(found.versionPath, { schema_version: CURRENT_SCHEMA, factory_version: options.factoryVersion ?? "" });
  }

  issueFile(id) {
    return join(this.dir, "issues", `${id}.md`);
  }

  issueIds() {
    return readdirSync(join(this.dir, "issues")).filter((name) => name.endsWith(".md")).map((name) => name.slice(0, -3));
  }

  // Parsed text is a slice of the file it came from, and a slice keeps the
  // whole file's text alive. The copy holds only what was parsed: on a
  // 498-issue ledger, 9.8 MB of heap instead of 22.8 MB, for 40 ms at start.
  load() {
    const stateFile = join(this.dir, "state.json");
    return copied({
      issues: this.issueIds().map((id) => this.readIssue(id)),
      history: this.logs.history.read(),
      runs: this.logs.runs.read(),
      dispatch: this.logs.dispatch.read(),
      state: existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : null,
    });
  }

  readIssue(id) {
    return parseIssue(readFileSync(this.issueFile(id), "utf8"));
  }

  // The issue file first, then its log rows: a crash in between leaves the
  // file ahead of the logs, and the next load rebuilds history from the logs.
  writeIssue(issue, { history = [], runs = [] } = {}) {
    writeAtomic(this.issueFile(issue.id), serializeIssue(issue));
    for (const row of history) this.logs.history.append(row);
    for (const row of runs) this.logs.runs.append(row);
  }

  appendDispatch(row) {
    this.logs.dispatch.append(row);
  }

  // Rows in their order, for a ledger moved in (move.mjs).
  appendRows(name, rows) {
    const log = this.logs[name];
    if (!log) throw new Error(`no such ledger log: ${name}`);
    log.appendAll(rows);
  }

  readLog(name) {
    const log = this.logs[name];
    if (!log) throw new Error(`no such ledger log: ${name}`);
    try {
      return log.read();
    } catch {
      return [];
    }
  }

  writeState(state) {
    writeAtomic(join(this.dir, "state.json"), `${JSON.stringify(state, null, 2)}\n`);
  }

  // What tells the search index that an issue file changed.
  stampOf(id) {
    const { size, mtimeMs } = statSync(this.issueFile(id));
    return `${size}:${mtimeMs}`;
  }

  issueStamps() {
    return this.issueIds().map((id) => ({ id, stamp: this.stampOf(id) }));
  }

  patchPath(id) {
    return join(this.dir, "patches", `${id}.patch`);
  }

  putPatch(id, text) {
    writeFileSync(this.patchPath(id), text);
  }

  readPatch(id) {
    const path = this.patchPath(id);
    return existsSync(path) ? readFileSync(path, "utf8") : null;
  }

  // The same bytes get the same name, so an existing file is kept.
  putAttachment(name, bytes) {
    const path = join(this.dir, "attachments", name);
    if (!existsSync(path)) writeAtomic(path, bytes);
  }

  attachmentPath(name) {
    if (!ATTACHMENT_NAME.test(name)) return null;
    const path = join(this.dir, "attachments", name);
    return existsSync(path) ? path : null;
  }

  attachmentNames() {
    return readdirSync(join(this.dir, "attachments")).filter((name) => ATTACHMENT_NAME.test(name)).sort();
  }

  readAttachment(name) {
    const path = this.attachmentPath(name);
    return path ? readFileSync(path) : null;
  }
}
