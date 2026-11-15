// The factory's ledger: tasks, schedule bookkeeping, settings, and the list of
// runs in flight. Plain JSON files under the state directory, written
// atomically. The control plane is the only writer; agents run in the work
// plane and never see this directory, so an agent cannot approve its own work.

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

export const STATES = [
  "proposed", // filed by an audit; a human accepts or dismisses it
  "queued", // waiting for triage
  "triaging",
  "needs_info", // triage asked the requester a question
  "plan_review", // a human approves, revises, or rejects the plan
  "ready", // approved plan, waiting for a build slot
  "building",
  "built", // has a patch; waiting for the review & merge step
  "merging", // the review & merge step is running
  "review", // a human decides on the patch
  "approved", // waiting to land
  "landing",
  "done", // landed as a commit in the factory's clone
  "reverted", // landed, then undone
  "rejected",
  "attention", // something went wrong; a human decides what happens next
];

// States in which a human, not the factory, has the next move.
export const HUMAN_STATES = ["proposed", "needs_info", "plan_review", "review", "attention"];
export const ACTIVE_STATES = ["triaging", "building", "merging", "landing"];

function readJson(path, fallback) {
  if (!existsSync(path)) return fallback;
  return JSON.parse(readFileSync(path, "utf8"));
}

function writeJson(path, value) {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(temp, path);
}

export class Store {
  constructor(dir) {
    this.dir = dir;
    for (const sub of ["", "tasks", "patches", "inbox", "inbox/processed"]) {
      mkdirSync(join(dir, sub), { recursive: true });
    }
    this.tasks = new Map();
    for (const name of readdirSync(join(dir, "tasks"))) {
      if (!name.endsWith(".json")) continue;
      const task = readJson(join(dir, "tasks", name));
      this.tasks.set(task.id, task);
    }
    this.meta = readJson(join(dir, "meta.json"), {
      next_task: 1,
      paused: false,
      policy: {},
      check: null,
      schedules: {},
      fingerprints: {},
      active: [],
      env: null,
      usage: null,
      sync: null,
      saves: {},
      connectors: {},
      external: {},
    });
    this.meta.connectors ??= {};
    this.meta.external ??= {};
    this.meta.saves ??= {};
  }

  saveMeta() {
    writeJson(join(this.dir, "meta.json"), this.meta);
  }

  // ---- tasks ------------------------------------------------------------

  createTask({ title, body = "", source = "human", state = "queued", severity = "", fingerprint = "", by = "human", type = "task", plan = "", risk = "" }) {
    const id = `T-${String(this.meta.next_task).padStart(4, "0")}`;
    this.meta.next_task += 1;
    const now = new Date().toISOString();
    const task = {
      id,
      // "task" changes the project; "flows" changes the factory's workflows.
      type,
      title: String(title).trim().slice(0, 200) || "Untitled",
      body: String(body),
      source,
      severity,
      fingerprint,
      state,
      kind: "",
      risk,
      summary: "",
      plan,
      question: "",
      feedback: "",
      fresh: false,
      attempts: 0,
      patch: null, // the current patch: stage, base, size, check, content id
      review: null, // the agent's recommendation from the merge step
      merge: null, // why it was merged automatically or sent to a human
      external: null, // the tracker issue this task was imported from
      approved_patch_id: "",
      commit: "",
      reverted_by: "",
      limit_retries: 0,
      error: "",
      failed_from: "",
      runs: [],
      thread: [],
      history: [{ at: now, from: "", to: state, by, note: `created from ${source}` }],
      created_at: now,
      updated_at: now,
    };
    if (fingerprint) this.meta.fingerprints[fingerprint] = id;
    this.tasks.set(id, task);
    this.saveMeta();
    this.saveTask(task);
    return task;
  }

  getTask(id) {
    return this.tasks.get(id) ?? null;
  }

  listTasks() {
    return [...this.tasks.values()].sort((a, b) => (a.id < b.id ? 1 : -1));
  }

  saveTask(task) {
    task.updated_at = new Date().toISOString();
    writeJson(join(this.dir, "tasks", `${task.id}.json`), task);
  }

  // Moves a task to a new state and records who did it and why.
  transition(task, to, by, note = "") {
    if (!STATES.includes(to)) throw new Error(`unknown task state: ${to}`);
    task.history.push({ at: new Date().toISOString(), from: task.state, to, by, note });
    task.state = to;
    this.saveTask(task);
    return task;
  }

  say(task, by, kind, text) {
    task.thread.push({ at: new Date().toISOString(), by, kind, text: String(text) });
    this.saveTask(task);
  }

  // ---- patches (the factory's artifact; one current patch per task) --------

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

  // ---- runs in flight ---------------------------------------------------

  addActive(entry) {
    this.meta.active.push(entry);
    this.saveMeta();
  }

  removeActive(runId) {
    this.meta.active = this.meta.active.filter((entry) => entry.run_id !== runId);
    this.saveMeta();
  }

  // ---- dispatch log (activity feed and the daily run budget) -------------

  logDispatch(entry) {
    appendFileSync(join(this.dir, "dispatch.jsonl"), `${JSON.stringify(entry)}\n`);
  }

  dispatches() {
    const path = join(this.dir, "dispatch.jsonl");
    if (!existsSync(path)) return [];
    return readFileSync(path, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  }

  dispatchesSince(sinceMs) {
    return this.dispatches().filter((entry) => Date.parse(entry.at) >= sinceMs);
  }
}
