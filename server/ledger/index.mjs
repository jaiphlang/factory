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
import { DEFAULT_PRIORITY, priorityFromSeverity } from "../core/priority.mjs";
import { COLUMNS, CURRENT_SCHEMA, FileBackend, inspectLedger, refuseNewer, versionPath, writeVersion } from "./file-backend.mjs";
import { newIssue } from "./new-issue.mjs";
import { assignDeep, Views } from "./views.mjs";
import { SearchIndex } from "./search.mjs";

export { CURRENT_SCHEMA, FileBackend, LedgerConflict, inspectLedger, refuseNewer, versionPath, writeVersion };

export const STATES = [
  "queued", // waiting for triage: where every new issue starts
  "triaging",
  "needs_info", // triage asked the requester a question
  "plan_review", // a human approves, revises, or rejects the plan
  "ready", // approved plan, waiting for a build slot
  "building",
  "delegated", // a child factory works on it; the factory polls it for the outcome
  "built", // the builder's patch, waiting for the reviewing agent
  "reviewing", // an agent reviews the patch
  "reviewed", // stored by older factories (waiting for the check); migration 0006 moves it to built
  "merging", // Integrate is replaying, testing and landing it
  "review", // a human decides on the patch
  "approved", // approved, waiting for Integrate
  "landing", // landed; the host validates the workflows it changes (or a sync resolution lands)
  "done", // landed as a commit in the factory's clone
  "reverted", // landed, then undone
  "rejected",
  "split", // triage turned the request into other issues: new ones, or plans of existing ones
  "attention", // something went wrong; a human decides what happens next
];

// States in which a human, not the factory, has the next move.
export const HUMAN_STATES = ["needs_info", "plan_review", "review", "attention"];
export const ACTIVE_STATES = ["triaging", "building", "reviewing", "merging", "landing"];

// Field-change rows keep the same columns; the field name is recovered from
// a note like `priority medium → low`. A first-word match is not enough:
// auto-merge's Approved note is `risk N is within your threshold…`.
const FIELD_NOTE = /^(priority|after|tier|effort|risk) .* → /;

function historyEntry(row) {
  const entry = { at: row.at, from: row.from, to: row.to, by: row.by, note: row.note };
  if (STATES.includes(row.to)) return entry;
  const field = FIELD_NOTE.exec(row.note ?? "")?.[1];
  if (field) entry.field = field;
  return entry;
}
// How many rows before the start dispatchesSince also reads.
const STRAGGLERS = 50;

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
  // `options.backend` keeps the ledger; the default is the folder at `dir`,
  // which refuses a newer or older schema before writing anything (guard.mjs).
  // Proposed issues are migrated at start (migrations/0001-proposed.mjs).
  constructor(dir, options = {}) {
    this.backend = options.backend ?? new FileBackend(dir, options);
    this.views = new Views(options.guard ? { mode: options.guard } : undefined);
    this.dir = this.backend.dir;
    const loaded = this.backend.load();
    this.dispatched = loaded.dispatch;
    // How much of each issue's history and runs is already in the logs.
    this.logged = new Map();
    // Drafts handed out (draft()), each with the version it was copied at.
    this.drafts = new WeakMap();
    this.versions = new Map();

    // Search reads the stored issues, not the issues held here.
    this.index = new SearchIndex(join(this.dir, "search-index.json"), {
      list: () => this.backend.issueStamps(),
      read: (id) => this.backend.readIssue(id),
    });

    this.issues = new Map();
    for (const issue of loaded.issues) {
      // Files written before a field existed do not have it.
      for (const field of ["parent", "after", "child", "hold", "untrusted", "audited", "tier", "effort", "upstream", "undoes", "suggested_risk"]) issue[field] ??= "";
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
    // Older files stored a severity. It is ignored; an open issue still at
    // the default medium priority takes the mapped one once, then the key
    // is dropped from memory (and from the file when that remap writes).
    const closed = new Set(["done", "reverted", "rejected", "split"]);
    for (const issue of this.issues.values()) {
      const mapped = priorityFromSeverity(issue.severity);
      if (mapped && issue.priority === DEFAULT_PRIORITY && mapped !== issue.priority && !closed.has(issue.state)) {
        issue.history.push({
          at: new Date().toISOString(), by: "factory", field: "priority",
          from: issue.priority, to: mapped, note: `priority ${issue.priority} → ${mapped}`,
        });
        issue.priority = mapped;
        this.saveIssue(issue);
      }
      delete issue.severity;
    }

    this.state = { ...DEFAULT_STATE, ...(loaded.state ?? {}) };
  }

  // Set by bindSecrets from ship_env: strips those values from issues, state and activity.
  scrub(value) {
    return this.redact && this.secretValues?.length ? this.redact(value, this.secretValues) : value;
  }

  saveState() {
    this.scrub(this.state);
    this.backend.writeState(this.state);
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
    const id = this.nextId();
    const issue = newIssue(id, new Date().toISOString(), fields);
    this.logged.set(id, { history: 0, runs: new Map() });
    this.write(issue);
    this.issues.set(id, issue);
    return this.views.view(issue, id);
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
  // written as the issue, and refreshed with what was written. Returns the
  // issue's view.
  update(ref, recipe = () => {}, { expect } = {}) {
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
    applyRecipe(draft, recipe, STATES);
    const written = this.views.plain(draft);
    this.write(written);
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
  write(issue) {
    this.scrub(issue);
    issue.updated_at = new Date().toISOString();
    const logged = this.logged.get(issue.id) ?? { history: 0, runs: new Map() };
    const history = issue.history.slice(logged.history).map((entry) => ({ ...entry, issue: issue.id }));
    const runs = [];
    for (const run of issue.runs) {
      if (logged.runs.get(run.run_id) === run.status) continue;
      runs.push({ at: logged.runs.has(run.run_id) ? new Date().toISOString() : run.started_at, issue: issue.id, run_id: run.run_id, def: run.def, status: run.status });
    }
    this.backend.writeIssue(issue, { history, runs });
    this.versions.set(issue.id, this.version(issue.id) + 1);
    try {
      this.index.put(issue, this.backend.stampOf(issue.id));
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
    this.backend.putPatch(id, text);
  }

  readPatch(id) {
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
    this.backend.putAttachment(name, bytes);
    return name;
  }

  // The file of a stored attachment, or null.
  attachmentPath(name) {
    return this.backend.attachmentPath(name);
  }

  // ---- runs in flight ---------------------------------------------------

  addActive(entry) {
    this.state.active.push(entry);
    this.saveState();
  }

  removeActive(runId) {
    this.state.active = this.state.active.filter((entry) => entry.run_id !== runId);
    this.saveState();
  }

  // ---- dispatch log (activity feed and the daily run budget) -------------

  logDispatch(entry) {
    if (entry.note) entry.note = this.scrub(entry.note);
    const record = Object.fromEntries(COLUMNS.dispatch.map((column) => [column, entry[column] === undefined || entry[column] === null ? "" : String(entry[column])]));
    this.backend.appendDispatch(record);
    this.dispatched.push(record);
  }

  // The rows of one log: "history", "runs" or "dispatch", as stored.
  logRows(name) {
    return this.backend.readLog(name);
  }

  dispatches() {
    return this.dispatched;
  }

  // The rows written at or after `sinceMs`, oldest first. The log is
  // appended in time order, so the start is found by halving; rows just
  // before it are checked too, for one a clock change wrote out of order.
  dispatchesSince(sinceMs) {
    const rows = this.dispatched;
    const at = (index) => Date.parse(rows[index].at);
    let low = 0;
    let high = rows.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (at(middle) >= sinceMs) high = middle;
      else low = middle + 1;
    }
    const inWindow = (entry) => Date.parse(entry.at) >= sinceMs;
    return [...rows.slice(Math.max(0, low - STRAGGLERS), low).filter(inWindow), ...rows.slice(low).filter(inWindow)];
  }
}
