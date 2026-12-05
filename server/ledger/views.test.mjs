import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { LedgerConflict, Store } from "./index.mjs";
import { assignDeep, guardMode, Views } from "./views.mjs";

const dirs = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function ledger() {
  const dir = mkdtempSync(join(tmpdir(), "factory-views-"));
  dirs.push(dir);
  return dir;
}

test("update writes first, then changes the issue every view shows", async () => {
  const dir = ledger();
  const store = new Store(dir, { guard: "throw" });
  const issue = await store.createIssue({ title: "Fix it" });
  const runs = issue.runs;
  const returned = await store.update(issue.id, (draft, op) => {
    draft.plan = "Do the thing.";
    draft.runs.push({ run_id: "r1", def: "triage", started_at: "2026-01-01T00:00:00.000Z", status: "running" });
    op.say("human", "comment", "Go.");
    op.transition("triaging", "factory", "picked up");
  });
  assert.equal(returned, issue, "the same view comes back");
  assert.equal(issue.state, "triaging");
  assert.equal(issue.plan, "Do the thing.");
  assert.equal(runs.length, 1, "a view of a nested array taken before stays current");
  assert.equal(issue.thread.at(-1).text, "Go.");
  const reread = new Store(dir).getIssue(issue.id);
  assert.equal(reread.state, "triaging");
  assert.deepEqual(reread.runs.map((run) => run.status), ["running"]);
  assert.deepEqual(reread.history.map((entry) => entry.to), ["queued", "triaging"]);
});

test("a write that fails leaves the issue in memory as it was", async () => {
  const store = new Store(ledger(), { guard: "throw" });
  const issue = await store.createIssue({ title: "Fix it" });
  const writeIssue = store.backend.writeIssue.bind(store.backend);
  store.backend.writeIssue = () => {
    throw new Error("disk full");
  };
  await assert.rejects(store.transition(issue, "triaging", "factory"), /disk full/);
  assert.equal(issue.state, "queued");
  assert.equal(issue.history.length, 1);
  store.backend.writeIssue = writeIssue;
  await store.transition(issue, "triaging", "factory");
  assert.deepEqual((await store.logRows("history")).map((row) => row.to), ["queued", "triaging"], "the failed change left no log row");
});

test("a recipe that throws writes nothing", async () => {
  const store = new Store(ledger(), { guard: "throw" });
  const issue = await store.createIssue({ title: "Fix it" });
  await assert.rejects(store.update(issue, (draft) => {
    draft.plan = "half";
    throw new Error("stop");
  }), /stop/);
  assert.equal(issue.plan, "");
  await assert.rejects(store.update(issue, async () => {}), /must not be async/);
  await assert.rejects(store.update(issue, (draft, op) => op.transition("nowhere", "factory")), /unknown issue state: nowhere/);
});

test("expect refuses a change to an issue that moved on", async () => {
  const store = new Store(ledger(), { guard: "throw" });
  const issue = await store.createIssue({ title: "Fix it" });
  await store.transition(issue, "triaging", "factory");
  await assert.rejects(store.update(issue, (draft, op) => op.transition("ready", "factory"), { expect: { state: "queued" } }), LedgerConflict);
  assert.equal(issue.state, "triaging");
  await store.update(issue, (draft, op) => op.transition("ready", "factory"), { expect: { state: "triaging" } });
  assert.equal(issue.state, "ready");
  await assert.rejects(store.update(issue, () => {}, { expect: (current) => current.plan === "x" }), /I-0001 changed: it is ready now/);
});

test("the guard refuses, records or allows a write to a view", async () => {
  const strict = new Store(ledger(), { guard: "throw" });
  const issue = await strict.createIssue({ title: "Fix it" });
  assert.throws(() => {
    issue.plan = "sneaky";
  }, /I-0001: "plan" was changed outside the store/);
  assert.throws(() => issue.history.push({}), /changed outside the store/);
  assert.throws(() => {
    delete issue.title;
  }, TypeError);
  assert.equal(issue.plan, "");

  const log = join(ledger(), "guard.jsonl");
  const recording = new Store(ledger(), { guard: "record" });
  recording.views.log = log;
  const other = await recording.createIssue({ title: "Fix it" });
  other.plan = "legacy";
  await recording.saveIssue(other);
  assert.equal(new Store(recording.dir).getIssue(other.id).plan, "legacy", "a recorded write still goes through");
  const [entry] = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(entry.issue, other.id);
  assert.equal(entry.field, "plan");
  assert.match(entry.at, /views\.test\.mjs/);

  const open = new Store(ledger(), { guard: "allow" });
  const third = await open.createIssue({ title: "Fix it" });
  third.plan = "allowed";
  assert.equal(third.plan, "allowed");
});

test("a value taken from one view and put into another issue is stored as plain data", async () => {
  const store = new Store(ledger(), { guard: "throw" });
  const first = await store.createIssue({ title: "One" });
  await store.update(first, (draft) => {
    draft.delegated = { child: "web", issue: "I-0003", state: "building" };
  });
  const second = await store.createIssue({ title: "Two" });
  await store.update(second, (draft) => {
    draft.delegated = first.delegated;
    draft.children = first.children.filter(() => true);
  });
  assert.deepEqual(store.snapshot(second).delegated, { child: "web", issue: "I-0003", state: "building" });
  assert.equal(structuredClone(store.snapshot(second)).delegated.child, "web");
  await store.update(first, (draft) => {
    draft.delegated.state = "done";
  });
  assert.equal(second.delegated.state, "building", "the two issues share nothing");
});

test("views read like plain issues", async () => {
  const store = new Store(ledger(), { guard: "throw" });
  const issue = await store.createIssue({ title: "Fix it" });
  assert.equal(store.getIssue(issue.id), issue);
  assert.equal(store.listIssues()[0], issue);
  assert.equal(store.findIssue((item) => item.title === "Fix it"), issue);
  assert.equal(JSON.parse(JSON.stringify(issue)).title, "Fix it");
  assert.deepEqual({ ...issue }.title, "Fix it");
  assert.ok(Array.isArray(issue.history));
  assert.deepEqual(Object.keys(store.snapshot(issue)), Object.keys(issue));
});

test("assignDeep keeps lists and their entries, replaces other objects, and drops removed keys", async () => {
  const runs = [{ run_id: "a", status: "running" }];
  const first = runs[0];
  const delegated = { child: "web", issue: "" };
  const target = { runs, gone: 1, patch: { files: 1 }, delegated };
  assignDeep(target, { runs: [{ run_id: "a", status: "done" }, { run_id: "b", status: "running" }], patch: null, delegated: { child: "web", issue: "I-3" } });
  assert.equal(target.runs, runs);
  assert.equal(runs[0], first);
  assert.equal(first.status, "done");
  assert.equal(runs.length, 2);
  assert.equal("gone" in target, false);
  assert.equal(target.patch, null);
  assert.notEqual(target.delegated, delegated);
  assert.equal(delegated.issue, "", "a record taken before keeps what it held");
  assert.equal(target.delegated.issue, "I-3");
});

test("a record taken from a view before a change keeps its old values", async () => {
  const store = new Store(ledger(), { guard: "throw" });
  const issue = await store.createIssue({ title: "Fix it" });
  await store.update(issue, (draft) => {
    draft.delegated = { child: "web", issue: "", state: "", error: "" };
  });
  const prior = issue.delegated;
  await store.update(issue, (draft) => {
    draft.delegated = { child: "api", issue: "I-9", state: "", error: "" };
  });
  assert.equal(prior.child, "web");
  assert.equal(issue.delegated.child, "api");
});

test("the guard's mode comes from FACTORY_LEDGER_GUARD, warn by default", async () => {
  assert.equal(guardMode({}), "warn");
  assert.equal(guardMode({ FACTORY_LEDGER_GUARD: "allow" }), "allow");
  assert.equal(guardMode({ FACTORY_LEDGER_GUARD: "throw" }), "throw");
  assert.equal(guardMode({ FACTORY_LEDGER_GUARD: "record" }), "record");
  assert.equal(guardMode({ FACTORY_LEDGER_GUARD: "nonsense" }), "warn");
  assert.equal(new Views({ mode: "throw" }).plain(null), null);
});

test("a draft is changed privately, written with update, and refreshed", async () => {
  const dir = ledger();
  const store = new Store(dir, { guard: "throw" });
  const issue = await store.createIssue({ title: "Fix it" });
  const draft = store.draft(issue.id);
  draft.plan = "Step one.";
  draft.attempts += 1;
  assert.equal(issue.plan, "", "nothing shows before the write");
  await store.transition(draft, "triaging", "factory");
  assert.equal(issue.state, "triaging");
  assert.equal(issue.plan, "Step one.");
  assert.equal(draft.state, "triaging", "the draft holds what was written");
  assert.equal(draft.history.length, 2);
  draft.plan = "Step two.";
  await store.update(draft);
  assert.equal(new Store(dir).getIssue(issue.id).plan, "Step two.");
  assert.equal(store.draft("I-9999"), null);
});

test("a draft of an issue that changed since is refused", async () => {
  const store = new Store(ledger(), { guard: "throw" });
  const issue = await store.createIssue({ title: "Fix it" });
  const draft = store.draft(issue);
  await store.transition(issue, "triaging", "factory");
  draft.plan = "stale";
  await assert.rejects(store.update(draft), /I-0001 changed since it was read: it is triaging now/);
  assert.equal(issue.plan, "");
  const fresh = store.draft(issue);
  fresh.plan = "current";
  await store.update(fresh);
  assert.equal(issue.plan, "current");
});

test("a draft of a draft is the same draft", async () => {
  const store = new Store(ledger(), { guard: "throw" });
  const issue = await store.createIssue({ title: "Fix it" });
  const draft = store.draft(issue);
  draft.plan = "in progress";
  assert.equal(store.draft(draft), draft);
  assert.equal(store.draft(draft).plan, "in progress");
});

test("warn lets a write through and names its place once", async (t) => {
  const store = new Store(ledger(), { guard: "warn" });
  const issue = await store.createIssue({ title: "Fix it" });
  const said = [];
  t.mock.method(console, "warn", (line) => said.push(line));
  for (const plan of ["one", "two"]) issue.plan = plan;
  assert.equal(issue.plan, "two");
  assert.equal(said.length, 1);
  assert.match(said[0], /I-0001 "plan" was changed outside the store at .*views\.test\.mjs/);
});

test("writes take turns: two changes asked for together both land, and expect is checked at its turn", async () => {
  const dir = ledger();
  const store = new Store(dir, { guard: "throw" });
  const issue = await store.createIssue({ title: "Fix it" });
  const first = store.update(issue, (draft, op) => op.transition("triaging", "factory"), { expect: { state: "queued" } });
  const second = store.update(issue, (draft, op) => op.transition("ready", "factory"), { expect: { state: "queued" } });
  const third = store.update(issue, (draft) => {
    draft.plan = "kept";
  });
  await first;
  await assert.rejects(second, /I-0001 changed: it is triaging now/);
  await third;
  const reread = new Store(dir).getIssue(issue.id);
  assert.equal(reread.state, "triaging");
  assert.equal(reread.plan, "kept");
  const ids = await Promise.all([store.createIssue({ title: "A" }), store.createIssue({ title: "B" })]);
  assert.deepEqual(ids.map((item) => item.id), ["I-0002", "I-0003"]);
});

test("a write nobody awaits is named in the log, and its failure is not left unhandled", async (t) => {
  const store = new Store(ledger(), { guard: "warn" });
  const issue = await store.createIssue({ title: "Fix it" });
  const said = [];
  t.mock.method(console, "warn", (line) => said.push(line));
  store.backend.writeIssue = () => {
    throw new Error("disk full");
  };
  // Left floating on purpose: this is what the guard reports.
  store.update(issue, (draft) => {
    draft.plan = "floating";
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(said.some((line) => /a write asked for at .*views\.test\.mjs.* is not awaited/.test(line)), said.join("\n"));
  assert.ok(said.some((line) => /which nothing waited for, failed: disk full/.test(line)), said.join("\n"));
  assert.equal(issue.plan, "");
});

test("a step that read an issue open cannot move it out of a closed state; a person's Reopen can", async () => {
  const store = new Store(ledger(), { guard: "throw" });
  const issue = await store.createIssue({ title: "Fix it" });
  await store.transition(issue, "building", "factory");
  const late = (draft, op) => op.transition("attention", "factory", "the build failed");
  await store.transition(issue, "rejected", "human");
  await assert.rejects(store.update(issue, late), (error) => error instanceof LedgerConflict && /I-0001 is rejected; a step that read it open would move it to attention/.test(error.message));
  assert.equal(issue.state, "rejected", "nothing was written");
  const shown = store.dispatches().at(-1);
  assert.equal(shown.kind, "control");
  assert.equal(shown.issue, "I-0001");
  assert.match(shown.note, /^refused a late step: I-0001 is rejected; a step that read it open would move it to attention$/);
  assert.equal((await store.logRows("dispatch")).at(-1).note, shown.note, "Activity shows it after a restart too");
  await store.transition(issue, "reverted", "human");
  assert.equal(issue.state, "reverted", "from one closed state to another is not a reopening");
  await store.update(issue, (draft, op) => op.reopen("queued", "human", "reopened"));
  assert.equal(issue.state, "queued");
  assert.deepEqual(issue.history.map((entry) => entry.to), ["queued", "building", "rejected", "reverted", "queued"]);
});
