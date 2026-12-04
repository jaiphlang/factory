import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { FileBackend, SqliteBackend, Store } from "./index.mjs";

const dirs = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function ledger() {
  const dir = mkdtempSync(join(tmpdir(), "factory-sqlite-"));
  dirs.push(dir);
  return dir;
}

const available = Boolean(process.getBuiltinModule?.("node:sqlite")?.DatabaseSync);
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da6364f8ff1f000301010018dd8db40000000049454e44ae426082", "hex");

test("a store on SQLite keeps issues, logs, state, patches and attachments, and reads them back", { skip: !available && "needs node:sqlite" }, async () => {
  const dir = ledger();
  const store = new Store(dir, { backend: new SqliteBackend(dir), guard: "throw" });
  const issue = await store.createIssue({ title: "Fix the retry test", body: "One run in ten." });
  await store.update(issue, (draft, op) => {
    draft.runs.push({ run_id: "r1", def: "triage", started_at: "2026-12-04T10:00:00.000Z", status: "running" });
    op.say("human", "comment", "The parser.");
    op.transition("triaging", "factory");
  });
  await store.savePatch(issue.id, "diff --git a/x b/x\n");
  const name = await store.saveAttachment(PNG);
  await store.logDispatch({ at: new Date().toISOString(), kind: "run", def: "triage", run_id: "r1", issue: issue.id });
  store.state.paused = true;
  await store.saveState();
  assert.equal(existsSync(join(dir, "ledger.db")), true);
  assert.equal(existsSync(join(dir, "issues")), false, "no issue files");

  const again = new Store(dir, { backend: new SqliteBackend(dir) });
  const read = again.getIssue(issue.id);
  assert.equal(read.state, "triaging");
  assert.deepEqual(read.history.map((entry) => entry.to), ["queued", "triaging"]);
  assert.deepEqual(read.runs.map((run) => run.status), ["running"]);
  assert.equal(read.thread[0].text, "The parser.");
  assert.equal(await again.readPatch(issue.id), "diff --git a/x b/x\n");
  assert.equal(readFileSync(again.backend.patchPath(issue.id), "utf8"), "diff --git a/x b/x\n", "a caller that needs a file gets one");
  assert.deepEqual(readFileSync(again.attachmentPath(name)), PNG);
  assert.equal(again.attachmentPath("../../etc/passwd"), null);
  assert.equal(again.state.paused, true);
  assert.equal(again.dispatches().length, 1);
  assert.deepEqual(again.searchIssues("retry", 8).map((hit) => hit.id), [issue.id]);
});

test("an issue and its log rows are written together or not at all", { skip: !available && "needs node:sqlite" }, async () => {
  const dir = ledger();
  const backend = new SqliteBackend(dir);
  const store = new Store(dir, { backend, guard: "throw" });
  const issue = await store.createIssue({ title: "Fix it" });
  const insert = backend.insert.bind(backend);
  backend.insert = (name, row) => {
    if (name === "history") throw new Error("disk full");
    return insert(name, row);
  };
  await assert.rejects(store.transition(issue, "triaging", "factory"), /disk full/);
  backend.insert = insert;
  const reread = new Store(dir, { backend: new SqliteBackend(dir) }).getIssue(issue.id);
  assert.equal(reread.state, "queued", "the issue was rolled back with its row");
  assert.equal(reread.history.length, 1);
  assert.equal(issue.state, "queued", "and memory never moved");
});

test("the first open on SQLite reads in a ledger of files, and sets the files aside", { skip: !available && "needs node:sqlite" }, async () => {
  const dir = ledger();
  const files = new Store(dir, { backend: new FileBackend(dir) });
  const issue = await files.createIssue({ title: "From the files" });
  await files.transition(issue, "triaging", "factory");
  await files.savePatch(issue.id, "patch\n");
  await files.logDispatch({ at: new Date().toISOString(), kind: "run", def: "triage", run_id: "r1", issue: issue.id });
  files.state.paused = true;
  await files.saveState();

  const moved = new Store(dir, { backend: new SqliteBackend(dir), guard: "throw" });
  assert.equal(moved.getIssue(issue.id).state, "triaging");
  assert.deepEqual(moved.getIssue(issue.id).history.map((entry) => entry.to), ["queued", "triaging"]);
  assert.equal(await moved.readPatch(issue.id), "patch\n");
  assert.equal(moved.dispatches().length, 1);
  assert.equal(moved.state.paused, true);
  assert.equal(existsSync(join(dir, "issues")), false, "no stale copy is left in the ledger's folder");
  assert.equal(existsSync(join(dir, "set-aside")), true, "set aside, not deleted");
  await moved.transition(moved.getIssue(issue.id), "ready", "factory");
  const reopened = new Store(dir, { backend: new SqliteBackend(dir) });
  assert.equal(reopened.getIssue(issue.id).state, "ready", "read in once; later opens use the database");
});

test("FACTORY_LEDGER chooses the backend, and an unknown one is refused", async () => {
  const { ledgerKind } = await import("./backends.mjs");
  const dir = mkdtempSync(join(tmpdir(), "factory-kind-"));
  try {
    assert.equal(ledgerKind(dir, {}), "files");
    assert.equal(ledgerKind(dir, { FACTORY_LEDGER: "sqlite" }), "sqlite");
    assert.equal(ledgerKind(dir, { FACTORY_LEDGER: "postgres" }), "postgres");
    assert.throws(() => ledgerKind(dir, { FACTORY_LEDGER: "mongo" }), /must be one of files, sqlite, postgres/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a ledger of files at an older schema is not read in: it is migrated on files first", { skip: !available && "needs node:sqlite" }, async () => {
  const dir = ledger();
  const files = new Store(dir, { backend: new FileBackend(dir) });
  await files.createIssue({ title: "Old" });
  const { writeVersion, versionPath } = await import("./index.mjs");
  writeVersion(versionPath(dir), { schema_version: 0, factory_version: "" });
  assert.throws(() => new SqliteBackend(dir, { migrating: true }), /schema 0, not \d+: start once with FACTORY_LEDGER=files/);
  assert.equal(existsSync(join(dir, "ledger.db")), false, "no half-read database is left");
});
