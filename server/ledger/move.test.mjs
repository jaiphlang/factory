// Moving a ledger between backends (move.mjs), and the record of which one
// holds it (kept-in.mjs). The Postgres legs run when FACTORY_TEST_POSTGRES_URL
// is set.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { Store } from "./index.mjs";
import { KEPT_IN, keptIn } from "./kept-in.mjs";
import { moveLedger } from "./move.mjs";

const url = process.env.FACTORY_TEST_POSTGRES_URL ?? "";
const sqlite = Boolean(process.getBuiltinModule?.("node:sqlite")?.DatabaseSync);
const roots = [];
const schemas = [];
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da6364f8ff1f000301010018dd8db40000000049454e44ae426082", "hex");

after(async () => {
  roots.forEach((root) => rmSync(root, { recursive: true, force: true }));
  if (!url || !schemas.length) return;
  const { default: pg } = await import("pg");
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  const names = await client.query("SELECT schema_name FROM information_schema.schemata WHERE schema_name LIKE ANY($1)", [schemas.map((schema) => `${schema}%`)]);
  for (const { schema_name: name } of names.rows) await client.query(`DROP SCHEMA "${name}" CASCADE`);
  await client.end();
});

// A state directory with a ledger/ in it, as a factory has.
function stateDir() {
  const root = mkdtempSync(join(tmpdir(), "factory-move-"));
  roots.push(root);
  return { root, dir: join(root, "ledger") };
}

let clock = Date.parse("2026-12-04T22:00:00Z");
const now = () => new Date((clock += 1000));

// Two issues whose log rows interleave, a patch, an attachment, dispatch rows
// and machine state: what a move must carry, in order.
async function filled(store) {
  const one = await store.createIssue({ title: "Fix the retry test", body: "One run in ten." });
  const two = await store.createIssue({ title: "Speed up the build" });
  await store.transition(one, "triaging", "factory");
  await store.transition(two, "triaging", "factory");
  await store.update(one, (draft, op) => {
    draft.runs.push({ run_id: "r1", def: "triage", started_at: "2026-12-04T10:00:00.000Z", status: "done" });
    op.say("human", "comment", "Line one,\nand \"two\".");
    op.transition("ready", "factory");
  });
  await store.transition(two, "ready", "factory");
  await store.savePatch(one.id, "diff --git a/x b/x\n+ok\n");
  const attachment = await store.saveAttachment(PNG);
  await store.logDispatch({ at: "2026-12-04T10:00:00.000Z", kind: "run", def: "triage", run_id: "r1", issue: one.id });
  await store.logDispatch({ at: "2026-12-04T10:01:00.000Z", kind: "run", def: "triage", run_id: "r2", issue: two.id });
  store.state.paused = true;
  await store.saveState();
  return { one: one.id, two: two.id, attachment };
}

async function same(dir, ids, env) {
  const store = await Store.open(dir, { env, guard: "throw" });
  try {
    assert.equal(store.listIssues().length, 2);
    assert.equal(store.getIssue(ids.one).state, "ready");
    assert.deepEqual(store.getIssue(ids.one).history.map((entry) => entry.to), ["queued", "triaging", "ready"]);
    assert.equal(store.getIssue(ids.one).thread[0].text, "Line one,\nand \"two\".");
    assert.deepEqual(store.getIssue(ids.one).runs.map((run) => run.run_id), ["r1"]);
    assert.deepEqual(store.historyRows().map((row) => `${row.issue}:${row.to}`), [
      `${ids.one}:queued`, `${ids.two}:queued`, `${ids.one}:triaging`, `${ids.two}:triaging`, `${ids.one}:ready`, `${ids.two}:ready`,
    ], "the history log keeps its order across issues");
    assert.deepEqual(store.dispatches().map((row) => row.run_id), ["r1", "r2"]);
    assert.equal(await store.readPatch(ids.one), "diff --git a/x b/x\n+ok\n");
    assert.deepEqual(readFileSync(store.attachmentPath(ids.attachment)), PNG);
    assert.equal(store.state.paused, true);
  } finally {
    await store.backend.close?.();
  }
}

test("a ledger moves from files to SQLite and back, whole and in order, and nothing is deleted", { skip: !sqlite && "needs node:sqlite" }, async () => {
  const { root, dir } = stateDir();
  const ids = await filled(new Store(dir, { guard: "throw" }));

  const there = await moveLedger(dir, { to: "sqlite", env: {}, now });
  assert.deepEqual([there.from, there.to, there.issues, there.rows], ["files", "sqlite", 2, 9]);
  assert.equal(there.aside, "", "SQLite held nothing to set aside");
  assert.equal(keptIn(dir).backend, "sqlite");
  assert.ok(there.left.startsWith(join(root, "set-aside")), "the files are set aside beside the ledger, where the start-up snapshot does not copy them");
  assert.ok(existsSync(join(there.left, "issues", `${ids.one}.md`)));
  assert.equal(existsSync(join(dir, "issues")), false, "no stale issue files are left for a tool to read");
  assert.ok(existsSync(join(dir, "inbox")), "the drop folder stays");
  await same(dir, ids, {});
  assert.throws(() => new Store(dir, { env: { FACTORY_LEDGER: "files" } }), /kept in sqlite.*ledger move --to files/);

  const store = await Store.open(dir, { env: {}, guard: "throw" });
  await store.transition(store.getIssue(ids.two), "rejected", "human");
  store.backend.close();

  const back = await moveLedger(dir, { to: "files", env: {}, now });
  assert.equal(keptIn(dir).backend, "files");
  assert.equal(back.aside, "");
  assert.ok(readdirSync(back.left).includes("ledger.db"), "the database is set aside, not deleted");
  assert.equal(existsSync(join(dir, "ledger.db")), false);
  const files = new Store(dir, { env: {}, guard: "throw" });
  assert.equal(files.getIssue(ids.two).state, "rejected", "the change made in SQLite came back");
  assert.deepEqual(files.historyRows().map((row) => row.to).slice(-2), ["ready", "rejected"], "the log came back in order, with the row written in SQLite last");
});

test("a ledger SQLite reads in on its first open is recorded, its files set aside with their attachments carried", { skip: !sqlite && "needs node:sqlite" }, async () => {
  const { root, dir } = stateDir();
  const ids = await filled(new Store(dir, { guard: "throw" }));
  const store = new Store(dir, { env: { FACTORY_LEDGER: "sqlite" } });
  assert.deepEqual(readFileSync(store.attachmentPath(ids.attachment)), PNG, "an image an issue refers to is still served");
  await store.transition(store.getIssue(ids.one), "rejected", "human");
  store.backend.close();
  assert.deepEqual(JSON.parse(readFileSync(join(dir, KEPT_IN), "utf8")), { backend: "sqlite" });
  assert.equal(existsSync(join(dir, "issues")), false);
  assert.equal(readdirSync(join(root, "set-aside")).filter((name) => name.endsWith("-files-read-in")).length, 1);
  assert.throws(() => new Store(dir, { env: { FACTORY_LEDGER: "files" } }), /kept in sqlite/);
  assert.equal(new Store(dir, { env: {} }).getIssue(ids.one).state, "rejected", "with FACTORY_LEDGER unset the record chooses");

  rmSync(join(dir, KEPT_IN));
  assert.throws(() => new Store(dir, { env: { FACTORY_LEDGER: "files" } }), /kept in sqlite/, "a ledger.db with no record is taken for an earlier SQLite ledger");
});

test("a move that fails part way leaves the ledger where it was", { skip: !sqlite && "needs node:sqlite" }, async () => {
  const { dir } = stateDir();
  const ids = await filled(new Store(dir, { guard: "throw" }));
  const { FileBackend, SqliteBackend } = await import("./index.mjs");
  const opener = async (at, backend) => {
    if (backend === "files") return new FileBackend(at);
    const target = new SqliteBackend(at, { noImport: true });
    target.appendRows = () => {
      throw new Error("disk full");
    };
    return target;
  };
  await assert.rejects(moveLedger(dir, { to: "sqlite", env: {}, now, opener }), /disk full/);
  assert.equal(keptIn(dir).backend, "files", "still kept in files");
  assert.equal(keptIn(dir).recorded, true, "and now recorded, though a half-written ledger.db is beside it");
  await same(dir, ids, {});
  const retried = await moveLedger(dir, { to: "sqlite", env: {}, now });
  assert.ok(readdirSync(retried.aside).includes("ledger.db"), "the half-written ledger.db is set aside, not reused");
  await same(dir, ids, {});
});

test("a copy that does not read back as the source is not recorded", { skip: !sqlite && "needs node:sqlite" }, async () => {
  const { dir } = stateDir();
  await filled(new Store(dir, { guard: "throw" }));
  const { FileBackend, SqliteBackend } = await import("./index.mjs");
  const opener = async (at, backend) => {
    if (backend === "files") return new FileBackend(at);
    const target = new SqliteBackend(at, { noImport: true });
    const write = target.writeIssue.bind(target);
    target.writeIssue = (issue, logs) => write({ ...issue, title: issue.title.toUpperCase() }, logs);
    return target;
  };
  await assert.rejects(moveLedger(dir, { to: "sqlite", env: {}, now, opener }), /does not read back as the source: issue I-\d+/);
  assert.equal(keptIn(dir).backend, "files");
});

test("a move is refused to where the ledger is, to an unknown backend, and from an older schema", async () => {
  const { root, dir } = stateDir();
  new Store(dir);
  await assert.rejects(moveLedger(dir, { to: "files", env: {} }), /already kept in files/);
  await assert.rejects(moveLedger(dir, { to: "mongo", env: {} }), /must be one of files, sqlite, postgres/);
  writeFileSync(join(root, "version.json"), JSON.stringify({ schema_version: 1, factory_version: "" }));
  await assert.rejects(moveLedger(dir, { to: "sqlite", env: {} }), /at schema 1.*start the factory once to migrate it/);
});

test("an unreadable record is reported, not taken for files", () => {
  const { dir } = stateDir();
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, KEPT_IN), "{");
  assert.throws(() => keptIn(dir), /cannot be read/);
  writeFileSync(join(dir, KEPT_IN), JSON.stringify({ backend: "mongo" }));
  assert.throws(() => new Store(dir, { env: {} }), /names no backend/);
});

test("a ledger moves through Postgres and back, and an old schema is set aside", { skip: (!url || !sqlite) && "set FACTORY_TEST_POSTGRES_URL to run against Postgres" }, async () => {
  const { dir } = stateDir();
  const schema = `move_${process.pid}`;
  schemas.push(schema);
  const env = { FACTORY_LEDGER_URL: url, FACTORY_LEDGER_SCHEMA: schema };
  const ids = await filled(new Store(dir, { guard: "throw" }));

  await moveLedger(dir, { to: "postgres", env, now });
  assert.deepEqual(keptIn(dir), { backend: "postgres", schema, recorded: true });
  await same(dir, ids, env);
  await assert.rejects(Store.open(dir, { env: { ...env, FACTORY_LEDGER_SCHEMA: "elsewhere" } }), /kept in the Postgres schema/);

  const away = await moveLedger(dir, { to: "sqlite", env, now });
  assert.match(away.left, new RegExp(`the Postgres schema ${schema}_moved_\\d{14}`), "the schema is renamed, not dropped");
  await same(dir, ids, env);
  await moveLedger(dir, { to: "files", env, now });
  await same(dir, ids, env);
  const { default: pg } = await import("pg");
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  await client.query(`CREATE SCHEMA "${schema}"`);
  await client.end();
  const back = await moveLedger(dir, { to: "postgres", env, now });
  assert.match(back.aside, new RegExp(`the Postgres schema ${schema}_before_\\d{14}`), "a schema already there is set aside, not reused");
  await same(dir, ids, env);
});

test("jaiph-factory ledger says where the ledger is and moves it, and not while the factory runs", { skip: !sqlite && "needs node:sqlite" }, async () => {
  const { execFileSync, spawnSync } = await import("node:child_process");
  const { recordPath } = await import("../workspace/launcher.mjs");
  const { root } = stateDir();
  execFileSync("git", ["init", "-q", root]);
  const bin = new URL("../../bin/factory", import.meta.url).pathname;
  const env = { ...process.env, FACTORY_STATE: join(root, "state"), FACTORY_LEDGER: "" };
  const run = (...args) => spawnSync(process.execPath, [bin, "ledger", ...args, "--workspace", root], { env, encoding: "utf8" });
  const ids = await filled(new Store(join(root, "state", "ledger"), { guard: "throw" }));

  assert.match(run().stdout, /is kept in files\n$/);
  assert.equal(run("move").status, 2, "move needs --to");
  writeFileSync(recordPath(join(root, "state")), JSON.stringify({ pid: process.pid }));
  const refused = run("move", "--to", "sqlite");
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /running: stop it first/);
  rmSync(recordPath(join(root, "state")));

  const moved = run("move", "--to", "sqlite");
  assert.equal(moved.status, 0, moved.stderr);
  assert.match(moved.stdout, /moved the ledger from files to sqlite: 2 issues, 9 log rows, checked/);
  assert.match(run().stdout, /is kept in sqlite\n$/);
  await same(join(root, "state", "ledger"), ids, {});
  const again = run("move", "--to", "sqlite");
  assert.equal(again.status, 1);
  assert.match(again.stderr, /not moved: the ledger is already kept in sqlite/);
});
