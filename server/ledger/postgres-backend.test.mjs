// The Postgres ledger against a real server: set FACTORY_TEST_POSTGRES_URL
// (a postgres:// string) to run these; without it they are skipped. Each test
// keeps its tables in a schema of its own and drops it after.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { FileBackend, PostgresBackend, Store } from "./index.mjs";
import { schemaName } from "./postgres-backend.mjs";

const url = process.env.FACTORY_TEST_POSTGRES_URL ?? "";
const skip = !url && "set FACTORY_TEST_POSTGRES_URL to run against Postgres";
const dirs = [];
const opened = [];
let count = 0;

after(async () => {
  for (const backend of opened) {
    await backend.query(`DROP SCHEMA IF EXISTS "${backend.schema}" CASCADE`).catch(() => {});
    await backend.close().catch(() => {});
  }
  dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

function ledger() {
  const dir = mkdtempSync(join(tmpdir(), "factory-postgres-"));
  dirs.push(dir);
  return dir;
}

function env(schema) {
  return { FACTORY_LEDGER: "postgres", FACTORY_LEDGER_URL: url, FACTORY_LEDGER_SCHEMA: schema };
}

async function open(dir, schema, options = {}) {
  const backend = await PostgresBackend.open(dir, { env: env(schema), ...options });
  opened.push(backend);
  return Store.open(dir, { backend, guard: "throw", ...options });
}

const fresh = () => `test_${process.pid}_${(count += 1)}`;
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da6364f8ff1f000301010018dd8db40000000049454e44ae426082", "hex");

test("a store on Postgres keeps issues, logs, state, patches and attachments, and reads them back", { skip }, async () => {
  const dir = ledger();
  const schema = fresh();
  const store = await open(dir, schema);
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
  assert.equal(existsSync(join(dir, "issues")), false, "no issue files");

  rmSync(join(dir, "cache"), { recursive: true, force: true });
  const again = await open(dir, schema);
  const read = again.getIssue(issue.id);
  assert.equal(read.state, "triaging");
  assert.deepEqual(read.history.map((entry) => entry.to), ["queued", "triaging"]);
  assert.deepEqual(read.runs.map((run) => run.status), ["running"]);
  assert.equal(read.thread[0].text, "The parser.");
  assert.equal(await again.readPatch(issue.id), "diff --git a/x b/x\n");
  assert.deepEqual(readFileSync(again.attachmentPath(name)), PNG, "copied back to this machine's cache");
  assert.equal(again.state.paused, true);
  assert.equal(again.dispatches().length, 1);
  assert.deepEqual(again.searchIssues("retry", 8).map((hit) => hit.id), [issue.id], "search reads the issues held in memory");
});

test("an issue and its log rows are written together or not at all", { skip }, async () => {
  const dir = ledger();
  const schema = fresh();
  const store = await open(dir, schema);
  const issue = await store.createIssue({ title: "Fix it" });
  const insert = store.backend.insert.bind(store.backend);
  store.backend.insert = (client, name, row) => (name === "history" ? Promise.reject(new Error("disk full")) : insert(client, name, row));
  await assert.rejects(store.transition(issue, "triaging", "factory"), /disk full/);
  store.backend.insert = insert;
  assert.equal(issue.state, "queued", "memory never moved");
  const reread = (await open(dir, schema)).getIssue(issue.id);
  assert.equal(reread.state, "queued", "the issue was rolled back with its row");
  assert.equal(reread.history.length, 1);
});

test("two factories on one database keep to their own schemas", { skip }, async () => {
  const one = await open(ledger(), fresh());
  const two = await open(ledger(), fresh());
  await one.createIssue({ title: "Mine" });
  assert.equal(two.listIssues().length, 0);
  assert.notEqual(schemaName("/a/ledger", {}), schemaName("/b/ledger", {}), "a schema is named after the ledger's directory by default");
  assert.throws(() => schemaName("/a", { FACTORY_LEDGER_SCHEMA: "Bad-Name" }), /lowercase letters/);
});

test("the first open of an empty schema reads in a ledger of files", { skip }, async () => {
  const dir = ledger();
  const files = new Store(dir, { backend: new FileBackend(dir) });
  const issue = await files.createIssue({ title: "From the files" });
  await files.transition(issue, "triaging", "factory");
  await files.savePatch(issue.id, "patch\n");
  const moved = await open(dir, fresh());
  assert.equal(moved.getIssue(issue.id).state, "triaging");
  assert.equal(await moved.readPatch(issue.id), "patch\n");
});

test("a Postgres ledger is opened with Store.open, and needs a connection string", async () => {
  const dir = ledger();
  assert.throws(() => new Store(dir, { env: { FACTORY_LEDGER: "postgres" } }), /answers later: open it with Store\.open/);
  await assert.rejects(Store.open(dir, { env: { FACTORY_LEDGER: "postgres" } }), /needs FACTORY_LEDGER_URL/);
});

test("a connection the server drops mid-write rolls the write back, and the next write gets a new one", { skip }, async () => {
  const dir = ledger();
  const schema = fresh();
  const store = await open(dir, schema);
  const issue = await store.createIssue({ title: "Fix it" });
  const insert = store.backend.insert.bind(store.backend);
  // The server ends this very connection between the issue and its history row.
  store.backend.insert = async (client, name, row) => {
    if (name === "history") await client.query("SELECT pg_terminate_backend(pg_backend_pid())");
    return insert(client, name, row);
  };
  await assert.rejects(store.transition(issue, "triaging", "factory"), /terminat/);
  store.backend.insert = insert;
  assert.equal(issue.state, "queued", "memory never moved");
  assert.equal((await open(dir, schema)).getIssue(issue.id).state, "queued", "nothing of the write was kept");

  await store.transition(issue, "triaging", "factory");
  assert.equal(issue.state, "triaging");
  const reread = (await open(dir, schema)).getIssue(issue.id);
  assert.deepEqual(reread.history.map((entry) => entry.to), ["queued", "triaging"], "one row for the one write that landed");
});

test("connections dropped while idle are replaced, and the factory keeps running", { skip }, async () => {
  const dir = ledger();
  const schema = fresh();
  const store = await open(dir, schema);
  const issue = await store.createIssue({ title: "Fix it" });
  const warned = [];
  const warn = console.warn;
  console.warn = (text) => warned.push(String(text));
  try {
    const { default: pg } = await import("pg");
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND datname = current_database() AND usename = current_user AND state = 'idle'");
    await admin.end();
    await new Promise((done) => setTimeout(done, 200));
    await store.transition(issue, "triaging", "factory");
    await store.logDispatch({ at: new Date().toISOString(), kind: "run", def: "triage", run_id: "r1", issue: issue.id });
  } finally {
    console.warn = warn;
  }
  assert.ok(warned.some((text) => /dropped while idle/.test(text)), "the drop is reported, not thrown");
  const reread = await open(dir, schema);
  assert.equal(reread.getIssue(issue.id).state, "triaging");
  assert.equal(reread.dispatches().length, 1);
});

test("a server that cannot be reached fails the open with its reason, and leaves no ledger files", { skip }, async () => {
  const dir = ledger();
  const env = { FACTORY_LEDGER: "postgres", FACTORY_LEDGER_URL: "postgres://factory@127.0.0.1:1/postgres", FACTORY_LEDGER_SCHEMA: fresh() };
  await assert.rejects(Store.open(dir, { env }), /^Error: the Postgres ledger at 127\.0\.0\.1:1\/postgres could not be opened: .*ECONNREFUSED/);
  assert.equal(existsSync(join(dir, "version.json")), false, "a fresh ledger is not stamped until its tables exist");
});

// Makes the next COMMIT lose its reply: "after" the server kept it, or
// "before" it was sent. The connection is then handed back as broken, as a
// dropped one is.
function loseCommitReply(backend, when) {
  const connect = backend.pool.connect.bind(backend.pool);
  // pool.query calls connect with a callback: those pass through.
  backend.pool.connect = async (callback) => {
    if (callback) return connect(callback);
    const client = await connect();
    const query = client.query.bind(client);
    client.query = (...args) => {
      if (args[0] !== "COMMIT" || !when) return query(...args);
      const kept = when === "after";
      when = null;
      return (kept ? query("COMMIT") : Promise.resolve()).then(() => {
        throw new Error("Connection terminated unexpectedly");
      });
    };
    return client;
  };
}

test("a COMMIT whose reply is lost is settled: a kept write succeeds, a lost one fails", { skip }, async () => {
  const dir = ledger();
  const schema = fresh();
  const store = await open(dir, schema);
  const issue = await store.createIssue({ title: "Kept" });
  loseCommitReply(store.backend, "after");
  await store.transition(issue, "triaging", "factory");
  assert.equal(store.getIssue(issue.id).state, "triaging");
  loseCommitReply(store.backend, "before");
  await assert.rejects(store.transition(issue, "plan_review", "factory"), /Connection terminated/);
  assert.equal(store.getIssue(issue.id).state, "triaging");
  const read = await store.backend.load();
  assert.equal(read.issues[0].state, "triaging");
  assert.deepEqual(read.history.map((row) => row.to), ["queued", "triaging"]);
  await store.transition(issue, "plan_review", "factory");
  assert.deepEqual((await store.backend.readLog("history")).map((row) => row.to), ["queued", "triaging", "plan_review"]);
});

test("a COMMIT never settled is asked about again; one that was kept stops the writes until a restart", { skip }, async () => {
  const dir = ledger();
  const schema = fresh();
  const store = await open(dir, schema);
  const issue = await store.createIssue({ title: "Unknown" });
  const backend = store.backend;
  backend.settleWaits = [0, 0];
  const query = backend.pool.query.bind(backend.pool);
  backend.pool.query = async () => {
    throw new Error("connect ECONNREFUSED");
  };
  loseCommitReply(backend, "after");
  await assert.rejects(store.transition(issue, "triaging", "factory"), /not known yet/);
  backend.pool.query = query;
  await assert.rejects(store.say(issue, "human", "comment", "hello"), /restart the factory/);
  await assert.rejects(store.logDispatch({ at: new Date().toISOString(), kind: "control", note: "x" }), /restart the factory/);
  const reopened = await open(dir, schema);
  assert.equal(reopened.getIssue(issue.id).state, "triaging");

  const other = await open(ledger(), fresh());
  const second = await other.createIssue({ title: "Not kept" });
  other.backend.settleWaits = [0];
  const otherQuery = other.backend.pool.query.bind(other.backend.pool);
  other.backend.pool.query = async () => {
    throw new Error("connect ECONNREFUSED");
  };
  loseCommitReply(other.backend, "before");
  await assert.rejects(other.transition(second, "triaging", "factory"), /not known yet/);
  other.backend.pool.query = otherQuery;
  await other.transition(second, "triaging", "factory");
  assert.equal((await other.backend.load()).issues[0].state, "triaging");
});
