import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { Store } from "./index.mjs";

const dirs = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "factory-backend-"));
  dirs.push(dir);
  return dir;
}

// A backend that keeps the ledger in memory: the interface in
// file-backend.mjs, and nothing else. A store on it must behave the same.
class MemoryBackend {
  constructor(dir) {
    this.dir = dir;
    this.issues = new Map();
    this.logs = { history: [], runs: [], dispatch: [] };
    this.state = null;
    this.patches = new Map();
    this.attachments = new Map();
    this.writes = 0;
  }

  load() {
    return { issues: [...this.issues.values()].map((issue) => structuredClone(issue)), ...structuredClone(this.logs), state: structuredClone(this.state) };
  }

  writeIssue(issue, { history = [], runs = [] } = {}) {
    this.writes += 1;
    const { history: _history, runs: _runs, ...stored } = structuredClone(issue);
    this.issues.set(issue.id, { ...stored, history: [], runs: [] });
    this.logs.history.push(...history.map(({ at, issue: id, from, to, by, note }) => ({ at, issue: id, from, to, by, note })));
    this.logs.runs.push(...runs.map((row) => ({ ...row })));
  }

  appendDispatch(row) {
    this.logs.dispatch.push({ ...row });
  }

  readLog(name) {
    return this.logs[name].map((row) => ({ ...row }));
  }

  writeState(state) {
    this.state = structuredClone(state);
  }

  stampOf(id) {
    return this.issues.get(id).updated_at;
  }

  issueStamps() {
    return [...this.issues.keys()].map((id) => ({ id, stamp: this.stampOf(id) }));
  }

  readIssue(id) {
    return structuredClone(this.issues.get(id));
  }

  patchPath() {
    return null;
  }

  putPatch(id, text) {
    this.patches.set(id, text);
  }

  readPatch(id) {
    return this.patches.get(id) ?? null;
  }

  putAttachment(name, bytes) {
    this.attachments.set(name, bytes);
  }

  attachmentPath() {
    return null;
  }
}

test("a store keeps its ledger in the backend it is given, and writes no ledger files", async () => {
  const dir = scratch();
  const backend = new MemoryBackend(dir);
  const store = new Store(dir, { backend });
  const issue = await store.createIssue({ title: "Fix the retry test", body: "It fails one run in ten." });
  await store.say(issue, "human", "comment", "The parser.");
  await store.transition(issue, "triaging", "factory");
  await store.savePatch(issue.id, "diff --git a/x b/x\n");
  await store.logDispatch({ at: new Date().toISOString(), kind: "run", def: "triage", run_id: "r1", issue: issue.id });
  store.state.paused = true;
  await store.saveState();

  for (const name of ["issues", "history.csv", "runs.csv", "dispatch.csv", "state.json", "version.json"]) {
    assert.equal(existsSync(join(dir, name)), false, `${name} was written`);
  }
  assert.deepEqual((await store.logRows("history")).map((row) => row.to), ["queued", "triaging"]);
  assert.equal((await store.logRows("dispatch")).length, 1);

  const again = new Store(dir, { backend });
  const read = again.getIssue(issue.id);
  assert.equal(read.state, "triaging");
  assert.deepEqual(read.history.map((entry) => entry.to), ["queued", "triaging"]);
  assert.equal(read.thread[0].text, "The parser.");
  assert.equal(await again.readPatch(issue.id), "diff --git a/x b/x\n");
  assert.equal(again.state.paused, true);
  assert.equal(again.dispatches().length, 1);
  assert.deepEqual(again.searchIssues("retry", 8).map((hit) => hit.id), [issue.id]);
});

test("a file-backed store answers its logs through logRows", async () => {
  const store = new Store(scratch());
  const issue = await store.createIssue({ title: "One" });
  await store.transition(issue, "triaging", "factory");
  assert.deepEqual((await store.logRows("history")).map((row) => [row.issue, row.to]), [[issue.id, "queued"], [issue.id, "triaging"]]);
  assert.deepEqual(await store.logRows("runs"), []);
  await assert.rejects(store.logRows("nope"), /no such ledger log/);
});

test("the rows since a time are found without reading the whole dispatch log, out-of-order stragglers included", async () => {
  const store = new Store(scratch());
  const base = Date.parse("2026-12-01T00:00:00.000Z");
  const iso = (minutes) => new Date(base + minutes * 60_000).toISOString();
  for (let minute = 0; minute < 3000; minute += 1) await store.logDispatch({ at: iso(minute), kind: "run", def: "build", run_id: `r${minute}` });
  // A clock set back writes one row earlier than the one before it.
  await store.logDispatch({ at: iso(2990), kind: "run", def: "build", run_id: "late" });
  await store.logDispatch({ at: iso(3000), kind: "run", def: "build", run_id: "r3000" });
  const since = store.dispatchesSince(base + 2990 * 60_000).map((row) => row.run_id);
  assert.deepEqual(since, [...Array.from({ length: 10 }, (_, index) => `r${2990 + index}`), "late", "r3000"]);
  assert.equal(store.dispatchesSince(base + 10_000 * 60_000).length, 0);
  assert.equal(store.dispatchesSince(0).length, 3002);
});

// The same backend, answering every call later, as a database would.
class LaterBackend extends MemoryBackend {}
for (const name of ["load", "writeIssue", "appendDispatch", "readLog", "writeState", "putPatch", "readPatch", "putAttachment"]) {
  LaterBackend.prototype[name] = async function later(...args) {
    await new Promise((resolve) => setImmediate(resolve));
    return MemoryBackend.prototype[name].apply(this, args);
  };
}

test("a backend that answers later is opened with Store.open and works the same", async () => {
  const dir = scratch();
  const backend = new LaterBackend(dir);
  assert.throws(() => new Store(dir, { backend }), /open it with Store\.open/);
  const store = await Store.open(dir, { backend, guard: "throw" });
  const issue = await store.createIssue({ title: "Fix the retry test" });
  await store.transition(issue, "triaging", "factory");
  await store.savePatch(issue.id, "diff\n");
  await store.logDispatch({ at: new Date().toISOString(), kind: "run", def: "triage", run_id: "r1", issue: issue.id });
  const again = await Store.open(dir, { backend });
  assert.equal(again.getIssue(issue.id).state, "triaging");
  assert.equal(await again.readPatch(issue.id), "diff\n");
  assert.equal(again.dispatches().length, 1);
});
