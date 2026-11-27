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

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { ATTACHMENT_NAME, attachmentName, imageKind, MAX_ATTACHMENT_BYTES } from "../core/attachments.mjs";
import { DEFAULT_PRIORITY, priorityFromSeverity } from "../core/priority.mjs";
import { csvLine, parseCsv } from "../core/csv.mjs";
import { CURRENT_SCHEMA, assertLedgerOpen, inspectLedger, refuseNewer, versionPath, writeVersion } from "./guard.mjs";
import { openingFields, parseIssue, serializeIssue } from "./issue-file.mjs";
import { SearchIndex } from "./search.mjs";

export { CURRENT_SCHEMA, inspectLedger, refuseNewer, versionPath, writeVersion };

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

const HISTORY = ["at", "issue", "from", "to", "by", "note"];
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
const RUNS = ["at", "issue", "run_id", "def", "status"];
// "connector" is filled only in rows older factories wrote for their connectors.
const DISPATCH = ["at", "kind", "def", "run_id", "issue", "stage", "schedule", "connector", "by", "note"];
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

function writeAtomic(path, text) {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, text);
  renameSync(temp, path);
}

// What tells the search index that an issue file changed.
function stampOf(path) {
  const { size, mtimeMs } = statSync(path);
  return `${size}:${mtimeMs}`;
}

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
}

export class Store {
  constructor(dir, options = {}) {
    // Refuse a newer or older schema before creating or rewriting anything.
    // Proposed issues are migrated at start (migrations/0001-proposed.mjs).
    const found = assertLedgerOpen(dir, options);
    this.dir = dir;
    for (const sub of ["", "issues", "patches", "attachments", "inbox", "inbox/processed"]) {
      mkdirSync(join(dir, sub), { recursive: true });
    }
    this.history = new Log(join(dir, "history.csv"), HISTORY);
    this.runs = new Log(join(dir, "runs.csv"), RUNS);
    this.dispatch = new Log(join(dir, "dispatch.csv"), DISPATCH);
    this.dispatched = this.dispatch.read();
    // How much of each issue's history and runs is already in the logs.
    this.logged = new Map();

    const issuesDir = join(dir, "issues");
    // Search reads the issue files, not the issues held here.
    this.index = new SearchIndex(join(dir, "search-index.json"), {
      list: () => readdirSync(issuesDir).filter((name) => name.endsWith(".md")).map((name) => ({ id: name.slice(0, -3), stamp: stampOf(join(issuesDir, name)) })),
      read: (id) => parseIssue(readFileSync(join(issuesDir, `${id}.md`), "utf8")),
    });

    this.issues = new Map();
    for (const name of readdirSync(issuesDir)) {
      if (!name.endsWith(".md")) continue;
      const issue = parseIssue(readFileSync(join(issuesDir, name), "utf8"));
      // Files written before a field existed do not have it.
      for (const field of ["parent", "after", "child", "hold", "untrusted", "audited", "tier", "effort", "upstream", "undoes", "suggested_risk"]) issue[field] ??= "";
      issue.children ??= [];
      issue.delegated ??= null;
      this.issues.set(issue.id, issue);
    }
    for (const row of this.history.read()) {
      this.issues.get(row.issue)?.history.push(historyEntry(row));
    }
    // A run has a row when it starts and another when its status changes;
    // the last row wins. Its label is the note of its dispatch row.
    const labels = new Map(this.dispatched.filter((row) => ["run", "system"].includes(row.kind) && row.note).map((row) => [row.run_id, row.note]));
    for (const row of this.runs.read()) {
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

    const stateFile = join(dir, "state.json");
    this.state = { ...DEFAULT_STATE, ...(existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {}) };
    if (found.fresh) writeVersion(found.versionPath, { schema_version: CURRENT_SCHEMA, factory_version: options.factoryVersion ?? "" });
  }

  // Set by bindSecrets from ship_env: strips those values from issues, state and activity.
  scrub(value) {
    return this.redact && this.secretValues?.length ? this.redact(value, this.secretValues) : value;
  }

  saveState() {
    this.scrub(this.state);
    writeAtomic(join(this.dir, "state.json"), `${JSON.stringify(this.state, null, 2)}\n`);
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

  createIssue({ title, body = "", source = "human", state = "queued", fingerprint = "", by = "human", type = "change", plan = "", priority = "", risk = "", suggested_risk = "", tier = "", effort = "", external = null, kind = "", summary = "", parent = "", after = "", child = "", untrusted = "", audited = "", upstream = "", undoes = "", note = "" }) {
    const id = this.nextId();
    const now = new Date().toISOString();
    const issue = {
      id,
      // "change" changes the project; "flows" changes the factory's workflows.
      type,
      title: String(title).replace(/\s+/g, " ").trim().slice(0, 200) || "Untitled",
      body: String(body),
      source,
      fingerprint,
      state,
      kind,
      // priority: "very high", "high", "medium", "low" or "lowest", which waiting issue is taken first.
      // suggested_risk: the requester's optional 1-10 hint; triage rates risk itself.
      ...openingFields({ priority, risk, suggested_risk }),
      tier, // chosen by triage: "quick", "deep" or "" (deep); agents.jh maps it to agents
      effort, // chosen by triage: "low", "medium", "high" or ""
      summary,
      plan,
      question: "",
      form: null, // the fields triage asked the question with, or null for free text
      feedback: "",
      requests_from: null, // where in the thread the current change requests start (factory/requests.mjs)
      review_fixes: 0, // rounds the reviewing agent has sent this back to build
      fresh: false,
      attempts: 0,
      patch: null, // the current patch: stage, base, size, check, content id
      submitted: null, // type "patch": the file, base and author it was submitted with
      confidence: null, // the builder's score for the patch, null when the workflows do not score (core/scores.mjs)
      quality: null, // the reviewer's score for the patch, likewise
      review: null, // the agent's recommendation from the check
      key_changes: null, // cited excerpts for the patch panel; null when none were given (core/key-changes.mjs)
      merge: null, // why it was merged automatically or sent to a human
      external, // the tracker issue this was imported from
      parent, // the issue triage split this one out of
      children: [], // when split: the issues the request went to
      after, // an issue that must be done before this one is built
      child: String(child ?? ""), // the child factory this part is for; delegated once `after` has landed there
      hold: "", // why a split request's chain is held, or a part could not be delegated; empty otherwise
      delegated: null, // when delegated: the child factory, its issue id, and that issue's last known state
      untrusted, // set when untrusted input was folded into or referenced by this issue: it never merges without a human
      audited, // the audit-filed issue this one was split from, absorbed or references: it never merges without a human
      upstream, // stored on sync-conflict issues, which are no longer filed (migration 0007)
      undoes, // an "Undo I-x" issue: the landed issue whose commit its patch takes out (clone.mjs)
      approved_patch_id: "",
      approved_change_id: "", // the approved patch's change id (core/patch.mjs): a replay that matches it keeps the approval
      commit: "",
      landed_at: null,
      reverted_by: "",
      limit_retries: 0,
      interruptions: 0, // runs cut off by a restart since the last success
      interventions: 0, // the watchdog's fixes since the last success (watchdog.mjs)
      error: "",
      failed_from: "",
      after_closed: "", // in attention because `after` closed, not because a run failed
      runs: [],
      thread: [],
      history: [{ at: now, from: "", to: state, by, note: note || `created from ${source}` }],
      created_at: now,
      updated_at: now,
    };
    this.issues.set(id, issue);
    this.logged.set(id, { history: 0, runs: new Map() });
    this.saveIssue(issue);
    return issue;
  }

  getIssue(id) {
    return this.issues.get(id) ?? null;
  }

  listIssues() {
    return [...this.issues.values()].sort((a, b) => (a.id < b.id ? 1 : -1));
  }

  findIssue(test) {
    for (const issue of this.issues.values()) if (test(issue)) return issue;
    return null;
  }

  // Issues whose id, title or text match the query, best first:
  // [{ id, title, snippet }]. See search.mjs.
  searchIssues(query, limit) {
    return this.index.search(query, limit);
  }

  // Writes the issue's file, updates the search index, and appends whatever
  // is new to the logs. The issue is saved even when the index is not: the
  // next search reads the file again.
  saveIssue(issue) {
    this.scrub(issue);
    issue.updated_at = new Date().toISOString();
    const file = join(this.dir, "issues", `${issue.id}.md`);
    writeAtomic(file, serializeIssue(issue));
    try {
      this.index.put(issue, stampOf(file));
    } catch (error) {
      console.warn(`search index not updated for ${issue.id}: ${error.message}`);
    }
    const logged = this.logged.get(issue.id);
    for (const entry of issue.history.slice(logged.history)) this.history.append({ ...entry, issue: issue.id });
    for (const run of issue.runs) {
      if (logged.runs.get(run.run_id) === run.status) continue;
      this.runs.append({ at: logged.runs.has(run.run_id) ? new Date().toISOString() : run.started_at, issue: issue.id, run_id: run.run_id, def: run.def, status: run.status });
    }
    this.markLogged(issue);
  }

  // Moves an issue to a new state and records who did it and why.
  transition(issue, to, by, note = "") {
    if (!STATES.includes(to)) throw new Error(`unknown issue state: ${to}`);
    issue.history.push({ at: new Date().toISOString(), from: issue.state, to, by, note });
    issue.state = to;
    this.saveIssue(issue);
    return issue;
  }

  say(issue, by, kind, text) {
    issue.thread.push({ at: new Date().toISOString(), by, kind, text: String(text) });
    this.saveIssue(issue);
  }

  // ---- patches (the factory's artifact; one current patch per issue) --------

  patchPath(id) {
    return join(this.dir, "patches", `${id}.patch`);
  }

  savePatch(id, text) {
    writeFileSync(this.patchPath(id), text);
  }

  readPatch(id) {
    const path = this.patchPath(id);
    return existsSync(path) ? readFileSync(path, "utf8") : null;
  }

  // ---- attachments (images issues refer to) -------------------------------

  // Stores an image and returns its name. The same bytes get the same name.
  saveAttachment(bytes) {
    if (bytes.length === 0) throw new Error("the file is empty");
    if (bytes.length > MAX_ATTACHMENT_BYTES) throw new Error(`an image may be at most ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB`);
    const kind = imageKind(bytes);
    if (!kind) throw new Error("only PNG, JPEG, GIF and WebP images can be attached");
    const name = attachmentName(bytes, kind);
    const path = join(this.dir, "attachments", name);
    if (!existsSync(path)) writeAtomic(path, bytes);
    return name;
  }

  // The file of a stored attachment, or null.
  attachmentPath(name) {
    if (!ATTACHMENT_NAME.test(name)) return null;
    const path = join(this.dir, "attachments", name);
    return existsSync(path) ? path : null;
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
    const record = Object.fromEntries(DISPATCH.map((column) => [column, entry[column] === undefined || entry[column] === null ? "" : String(entry[column])]));
    this.dispatch.append(record);
    this.dispatched.push(record);
  }

  dispatches() {
    return this.dispatched;
  }

  dispatchesSince(sinceMs) {
    return this.dispatched.filter((entry) => Date.parse(entry.at) >= sinceMs);
  }
}
