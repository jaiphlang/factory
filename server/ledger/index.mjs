// The factory's ledger: its only database. Open files you can read, diff,
// and edit with any tool.
//
//   issues/I-0007.md   one issue: header fields, request, plan, conversation
//   history.csv        every state or field change of every issue (append-only)
//   runs.csv           every run started for an issue, and how it ended (append-only)
//   dispatch.csv       every run the factory started, and control events (append-only)
//   patches/I-0007.patch   the issue's current patch
//   attachments/        images issues refer to, named by their content
//   state.json         small machine state: settings, runs in flight, last readings
//   inbox/             drop folder for new issues
//   search-index.json  which issues hold which words: a cache, safe to delete
//
// The control plane is the only writer. Docker does not mount this directory.
// The improvement audit gets history.csv, runs.csv and issues/ only
// (server/workers/commands.mjs), so state.json never enters the container.
//
// The store holds the ledger in memory and decides what to write; a backend
// keeps it (file-backend.mjs, the files above). docs/ledger-store.md has the
// plan for other backends.

import { join } from "node:path";

import { attachmentName, imageKind, MAX_ATTACHMENT_BYTES } from "../core/attachments.mjs";
import { applyRecipe, checkExpected, LedgerConflict } from "../core/recipe.mjs";
import { COLUMNS, CURRENT_SCHEMA, FileBackend, inspectLedger, openBackend, openBackendLater, PostgresBackend, refuseNewer, SqliteBackend, versionPath, writeVersion } from "./backends.mjs";
import { ACTIVE_STATES, HUMAN_STATES, historyEntry, newIssue, remapRisk, remapSeverity, STATES } from "./issue-shape.mjs";
import { assignDeep, tracked, Views } from "./views.mjs";
import { KEEP_HISTORY, KEEP_ROWS, recentRows, rowsSince } from "./windows.mjs";
import { SearchIndex } from "./search.mjs";

export { ACTIVE_STATES, CURRENT_SCHEMA, FileBackend, HUMAN_STATES, LedgerConflict, PostgresBackend, SqliteBackend, STATES, inspectLedger, refuseNewer, versionPath, writeVersion };

const DEFAULT_STATE = {
  paused: false,
  policy: {},
  check: null,
  schedules: {},
  active: [],
  env: null,
  usage: null,
  sync: null,
  saves: {},
};

export class Store {
  // Opens a ledger on any backend, one whose load answers later included.
  static async open(dir, options = {}) {
    const backend = options.backend ?? (await openBackendLater(dir, options));
    const store = new Store(dir, { ...options, backend, loaded: await backend.load() });
    await store.started;
    return store;
  }

  // `options.backend` keeps the ledger; the default is the one FACTORY_LEDGER
  // names at `dir` (backends.mjs): the folder of files unless it says sqlite,
  // which refuses a newer or older schema before writing anything (guard.mjs).
  // `new Store` needs a backend whose load answers at once; Store.open takes
  // any. Proposed issues are migrated at start (migrations/0001-proposed.mjs).
  constructor(dir, options = {}) {
    this.backend = options.backend ?? openBackend(dir, options);
    this.views = new Views(options.guard ? { mode: options.guard } : undefined);
    this.dir = this.backend.dir;
    const loaded = options.loaded ?? this.backend.load();
    if (typeof loaded?.then === "function") throw new Error("this ledger's backend loads later: open it with Store.open");
    // Each schedule's last run, from the whole log; the log itself is held
    // only as far back as recentRows keeps (dispatches).
    this.lastRuns = new Map();
    for (const row of loaded.dispatch) if (row.schedule && row.run_id) this.lastRuns.set(row.schedule, row.run_id);
    // Writes go one at a time, in the order asked (enqueue).
    this.queue = Promise.resolve();
    this.waiting = 0;
    this.dispatched = recentRows(loaded.dispatch);
    // How much of each issue's history and runs is already in the logs.
    this.logged = new Map();
    // Drafts handed out (draft()), each with the version it was copied at.
    this.drafts = new WeakMap();
    this.versions = new Map();

    // Search reads the stored issues, not the issues held here, from a
    // backend that reads them at once; from memory for one that answers later.
    const stored = typeof this.backend.issueStamps === "function";
    this.index = new SearchIndex(join(this.dir, "search-index.json"), stored
      ? { list: () => this.backend.issueStamps(), read: (id) => this.backend.readIssue(id) }
      : { list: () => [...this.issues.values()].map((issue) => ({ id: issue.id, stamp: String(issue.updated_at ?? "") })), read: (id) => this.views.plain(this.issues.get(id)) });

    this.issues = new Map();
    for (const issue of loaded.issues) {
      remapRisk(issue);
      // Files written before a field existed do not have it.
      for (const field of ["parent", "after", "child", "hold", "untrusted", "audited", "tier", "effort", "upstream", "undoes", "suggested_safety"]) issue[field] ??= "";
      issue.children ??= [];
      issue.delegated ??= null;
      this.issues.set(issue.id, issue);
    }
    for (const row of loaded.history) {
      this.issues.get(row.issue)?.history.push(historyEntry(row));
    }
    // A run has a row when it starts and another when its status changes;
    // the last row wins. Its label is the note of its dispatch row.
    const labels = new Map(this.dispatched.filter((row) => ["run", "system"].includes(row.kind) && row.note).map((row) => [row.run_id, row.note]));
    for (const row of loaded.runs) {
      const issue = this.issues.get(row.issue);
      if (!issue) continue;
      const known = issue.runs.find((run) => run.run_id === row.run_id);
      const label = labels.get(row.run_id);
      if (known) known.status = row.status;
      else issue.runs.push({ run_id: row.run_id, def: row.def, started_at: row.at, status: row.status, ...(label ? { label } : {}) });
    }
    for (const issue of this.issues.values()) this.markLogged(issue);
    // The history log's newest rows, for Activity (windows.mjs).
    this.recentHistory = loaded.history.slice(-KEEP_HISTORY).map((row) => ({ issue: row.issue, ...historyEntry(row) }));
    // Older files stored a severity: an open issue still at the default
    // priority takes the mapped one once (issue-shape.mjs).
    const remapped = [...this.issues.values()].filter(remapSeverity).map((issue) => this.saveIssue(issue));
    // Store.open waits for these; with a file backend they are written now.
    this.started = Promise.all(remapped);

    this.state = { ...DEFAULT_STATE, ...(loaded.state ?? {}) };
  }

  // The history log's newest rows, oldest first, each with its issue.
  historyRows() {
    return this.recentHistory;
  }

  // Set by bindSecrets from ship_env: strips those values from issues, state and activity.
  scrub(value) {
    return this.redact && this.secretValues?.length ? this.redact(value, this.secretValues) : value;
  }

  // Machine state changes in memory first; this writes it as it is then.
  saveState() {
    return this.enqueue(async () => {
      this.scrub(this.state);
      await this.backend.writeState(this.state);
    });
  }

  // Every write waits its turn: one at a time, in the order asked, so a
  // check made when its turn comes (expect, a draft's version, the next id)
  // holds when it writes. An idle queue starts the write at once, so a
  // backend that writes at once (files) has written before this returns.
  // The promise must be awaited (views.mjs tracked).
  enqueue(work) {
    const run = this.waiting === 0 ? (async () => work())() : this.queue.then(work);
    this.waiting += 1;
    this.queue = run.then(() => {}, () => {}).finally(() => {
      this.waiting -= 1;
    });
    return tracked(run, this.views.mode);
  }

  // ---- issues -------------------------------------------------------------

  markLogged(issue) {
    this.logged.set(issue.id, { history: issue.history.length, runs: new Map(issue.runs.map((run) => [run.run_id, run.status])) });
  }

  nextId() {
    let highest = 0;
    for (const id of this.issues.keys()) highest = Math.max(highest, Number(id.slice(2)) || 0);
    return `I-${String(highest + 1).padStart(4, "0")}`;
  }

  createIssue(fields) {
    return this.enqueue(async () => {
      const id = this.nextId();
      const issue = newIssue(id, new Date().toISOString(), fields);
      this.logged.set(id, { history: 0, runs: new Map() });
      await this.write(issue);
      this.issues.set(id, issue);
      return this.views.view(issue, id);
    });
  }

  // Read-only views (views.mjs): change an issue with update.
  getIssue(id) {
    const issue = this.issues.get(id);
    return issue ? this.views.view(issue, id) : null;
  }

  listIssues() {
    return [...this.issues.values()].sort((a, b) => (a.id < b.id ? 1 : -1)).map((issue) => this.views.view(issue, issue.id));
  }

  findIssue(test) {
    for (const issue of this.issues.values()) {
      const view = this.views.view(issue, issue.id);
      if (test(view)) return view;
    }
    return null;
  }

  // A plain copy of an issue, for code that must hold or send one as data.
  snapshot(issue) {
    return this.views.plain(issue);
  }

  // Issues whose id, title or text match the query, best first:
  // [{ id, title, snippet }]. See search.mjs.
  searchIssues(query, limit) {
    return this.index.search(query, limit);
  }

  // Changes one issue: `recipe(draft, op)` changes a copy, which is written
  // first; only then does the issue in memory (and every view of it) change.
  // op.transition(to, by, note) and op.say(by, kind, text) add history and
  // messages to the draft. `expect` ({ state } or a function of the issue) is
  // checked first; a mismatch writes nothing and throws LedgerConflict.
  // `ref` is the issue's view or id, or a draft from draft(): that draft is
  // written as the issue, and refreshed with what was written. Resolves to
  // the issue's view. Everything is checked when the write's turn comes.
  update(ref, recipe = () => {}, options = {}) {
    return this.enqueue(() => this.change(ref, recipe, options));
  }

  async change(ref, recipe, { expect } = {}) {
    const id = typeof ref === "string" ? ref : ref?.id;
    const issue = this.issues.get(id);
    if (!issue) throw new Error(`no such issue: ${id}`);
    const view = this.views.view(issue, id);
    checkExpected(view, expect);
    const fromDraft = this.drafts.has(ref);
    if (fromDraft && this.drafts.get(ref) !== this.version(id)) {
      throw new LedgerConflict(`${id} changed since it was read: it is ${issue.state} now`);
    }
    // Any other object that is not this issue's view is saved as the issue:
    // what saveIssue did with any object it was given.
    const given = typeof ref === "object" && this.views.target(ref) !== issue ? ref : issue;
    const draft = this.views.plain(given);
    try {
      applyRecipe(draft, recipe, STATES);
    } catch (error) {
      // A late step refused by the closed-state rule is shown in Activity.
      if (error.late) await this.appendRecord(this.dispatchRecord({ at: new Date().toISOString(), kind: "control", issue: id, by: "factory", note: `refused a late step: ${error.message}` })).catch(() => {});
      throw error;
    }
    const written = this.views.plain(draft);
    await this.write(written);
    assignDeep(issue, written);
    if (fromDraft) {
      assignDeep(ref, this.views.plain(written));
      this.drafts.set(ref, this.version(id));
    }
    return view;
  }

  // A private, writable copy of an issue for work that changes it in several
  // steps: change it freely, then write it with update(draft). The write is
  // refused (LedgerConflict) when the issue changed since the copy was made.
  // A draft given is returned as it is.
  draft(ref) {
    if (this.drafts.has(ref)) return ref;
    const id = typeof ref === "string" ? ref : ref?.id;
    const issue = this.issues.get(id);
    if (!issue) return null;
    const copy = this.views.plain(issue);
    this.drafts.set(copy, this.version(id));
    return copy;
  }

  // How many times this process has written the issue.
  version(id) {
    return this.versions.get(id) ?? 0;
  }

  // Writes an issue and its new log rows, then updates the search index.
  // The issue is written even when the index is not: the next search reads
  // it again.
  async write(issue) {
    this.scrub(issue);
    issue.updated_at = new Date().toISOString();
    const logged = this.logged.get(issue.id) ?? { history: 0, runs: new Map() };
    const history = issue.history.slice(logged.history).map((entry) => ({ ...entry, issue: issue.id }));
    const runs = [];
    for (const run of issue.runs) {
      if (logged.runs.get(run.run_id) === run.status) continue;
      runs.push({ at: logged.runs.has(run.run_id) ? new Date().toISOString() : run.started_at, issue: issue.id, run_id: run.run_id, def: run.def, status: run.status });
    }
    await this.backend.writeIssue(issue, { history, runs });
    this.recentHistory.push(...history.map(({ issue: id, ...entry }) => ({ issue: id, ...entry })));
    if (this.recentHistory.length > 2 * KEEP_HISTORY) this.recentHistory = this.recentHistory.slice(-KEEP_HISTORY);
    this.versions.set(issue.id, this.version(issue.id) + 1);
    try {
      this.index.put(issue, typeof this.backend.stampOf === "function" ? this.backend.stampOf(issue.id) : String(issue.updated_at ?? ""));
    } catch (error) {
      console.warn(`search index not updated for ${issue.id}: ${error.message}`);
    }
    this.markLogged(issue);
  }

  // Writes the issue as it is. Older callers change a view, then save it;
  // new code uses update.
  saveIssue(issue) {
    return this.update(issue);
  }

  // Moves an issue to a new state and records who did it and why.
  transition(issue, to, by, note = "") {
    return this.update(issue, (draft, op) => op.transition(to, by, note));
  }

  say(issue, by, kind, text) {
    return this.update(issue, (draft, op) => op.say(by, kind, text));
  }

  // ---- patches (the factory's artifact; one current patch per issue) --------

  patchPath(id) {
    return this.backend.patchPath(id);
  }

  savePatch(id, text) {
    return this.enqueue(() => this.backend.putPatch(id, text));
  }

  async readPatch(id) {
    return this.backend.readPatch(id);
  }

  // ---- attachments (images issues refer to) -------------------------------

  // Stores an image and returns its name. The same bytes get the same name.
  saveAttachment(bytes) {
    if (bytes.length === 0) throw new Error("the file is empty");
    if (bytes.length > MAX_ATTACHMENT_BYTES) throw new Error(`an image may be at most ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB`);
    const kind = imageKind(bytes);
    if (!kind) throw new Error("only PNG, JPEG, GIF and WebP images can be attached");
    const name = attachmentName(bytes, kind);
    return this.enqueue(async () => {
      await this.backend.putAttachment(name, bytes);
      return name;
    });
  }

  // The file of a stored attachment, or null.
  attachmentPath(name) {
    return this.backend.attachmentPath(name);
  }

  // ---- runs in flight ---------------------------------------------------

  addActive(entry) {
    this.state.active.push(entry);
    return this.saveState();
  }

  removeActive(runId) {
    this.state.active = this.state.active.filter((entry) => entry.run_id !== runId);
    return this.saveState();
  }

  // ---- dispatch log (activity feed and the daily run budget) -------------

  logDispatch(entry) {
    const record = this.dispatchRecord(entry);
    return this.enqueue(() => this.appendRecord(record));
  }

  dispatchRecord(entry) {
    if (entry.note) entry.note = this.scrub(entry.note);
    return Object.fromEntries(COLUMNS.dispatch.map((column) => [column, entry[column] === undefined || entry[column] === null ? "" : String(entry[column])]));
  }

  // Inside a write's turn.
  async appendRecord(record) {
    await this.backend.appendDispatch(record);
    this.dispatched.push(record);
    if (record.schedule && record.run_id) this.lastRuns.set(record.schedule, record.run_id);
    if (this.dispatched.length > 2 * KEEP_ROWS) this.dispatched = recentRows(this.dispatched);
  }

  // The rows of one log: "history", "runs" or "dispatch", as stored.
  async logRows(name) {
    return this.backend.readLog(name);
  }

  // The recent dispatch rows, oldest first: the last day's, and at least the
  // last KEEP_ROWS. The whole log is logRows("dispatch").
  dispatches() {
    return this.dispatched;
  }

  // Each schedule's last run id, from the whole log: schedule -> run id.
  scheduleRuns() {
    return this.lastRuns;
  }

  // The rows written at or after `sinceMs`, oldest first. The log is
  // appended in time order, so the start is found by halving; rows just
  // before it are checked too, for one a clock change wrote out of order.
  dispatchesSince(sinceMs) {
    return rowsSince(this.dispatched, sinceMs);
  }
}
