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

test("update writes first, then changes the issue every view shows", () => {
  const dir = ledger();
  const store = new Store(dir, { guard: "throw" });
  const issue = store.createIssue({ title: "Fix it" });
  const runs = issue.runs;
  const returned = store.update(issue.id, (draft, op) => {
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

test("a write that fails leaves the issue in memory as it was", () => {
  const store = new Store(ledger(), { guard: "throw" });
  const issue = store.createIssue({ title: "Fix it" });
  const writeIssue = store.backend.writeIssue.bind(store.backend);
  store.backend.writeIssue = () => {
    throw new Error("disk full");
  };
  assert.throws(() => store.transition(issue, "triaging", "factory"), /disk full/);
  assert.equal(issue.state, "queued");
  assert.equal(issue.history.length, 1);
  store.backend.writeIssue = writeIssue;
  store.transition(issue, "triaging", "factory");
  assert.deepEqual(store.logRows("history").map((row) => row.to), ["queued", "triaging"], "the failed change left no log row");
});

test("a recipe that throws writes nothing", () => {
  const store = new Store(ledger(), { guard: "throw" });
  const issue = store.createIssue({ title: "Fix it" });
  assert.throws(() => store.update(issue, (draft) => {
    draft.plan = "half";
    throw new Error("stop");
  }), /stop/);
  assert.equal(issue.plan, "");
  assert.throws(() => store.update(issue, async () => {}), /must not be async/);
  assert.throws(() => store.update(issue, (draft, op) => op.transition("nowhere", "factory")), /unknown issue state: nowhere/);
});

test("expect refuses a change to an issue that moved on", () => {
  const store = new Store(ledger(), { guard: "throw" });
  const issue = store.createIssue({ title: "Fix it" });
  store.transition(issue, "triaging", "factory");
  const conflict = assert.throws(() => store.update(issue, (draft, op) => op.transition("ready", "factory"), { expect: { state: "queued" } }), LedgerConflict);
  assert.equal(conflict, undefined);
  assert.equal(issue.state, "triaging");
  store.update(issue, (draft, op) => op.transition("ready", "factory"), { expect: { state: "triaging" } });
  assert.equal(issue.state, "ready");
  assert.throws(() => store.update(issue, () => {}, { expect: (current) => current.plan === "x" }), /I-0001 changed: it is ready now/);
});

test("the guard refuses, records or allows a write to a view", () => {
  const strict = new Store(ledger(), { guard: "throw" });
  const issue = strict.createIssue({ title: "Fix it" });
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
  const other = recording.createIssue({ title: "Fix it" });
  other.plan = "legacy";
  recording.saveIssue(other);
  assert.equal(new Store(recording.dir).getIssue(other.id).plan, "legacy", "a recorded write still goes through");
  const [entry] = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(entry.issue, other.id);
  assert.equal(entry.field, "plan");
  assert.match(entry.at, /views\.test\.mjs/);

  const open = new Store(ledger(), { guard: "allow" });
  const third = open.createIssue({ title: "Fix it" });
  third.plan = "allowed";
  assert.equal(third.plan, "allowed");
});

test("a value taken from one view and put into another issue is stored as plain data", () => {
  const store = new Store(ledger(), { guard: "throw" });
  const first = store.createIssue({ title: "One" });
  store.update(first, (draft) => {
    draft.delegated = { child: "web", issue: "I-0003", state: "building" };
  });
  const second = store.createIssue({ title: "Two" });
  store.update(second, (draft) => {
    draft.delegated = first.delegated;
    draft.children = first.children.filter(() => true);
  });
  assert.deepEqual(store.snapshot(second).delegated, { child: "web", issue: "I-0003", state: "building" });
  assert.equal(structuredClone(store.snapshot(second)).delegated.child, "web");
  store.update(first, (draft) => {
    draft.delegated.state = "done";
  });
  assert.equal(second.delegated.state, "building", "the two issues share nothing");
});

test("views read like plain issues", () => {
  const store = new Store(ledger(), { guard: "throw" });
  const issue = store.createIssue({ title: "Fix it" });
  assert.equal(store.getIssue(issue.id), issue);
  assert.equal(store.listIssues()[0], issue);
  assert.equal(store.findIssue((item) => item.title === "Fix it"), issue);
  assert.equal(JSON.parse(JSON.stringify(issue)).title, "Fix it");
  assert.deepEqual({ ...issue }.title, "Fix it");
  assert.ok(Array.isArray(issue.history));
  assert.deepEqual(Object.keys(store.snapshot(issue)), Object.keys(issue));
});

test("assignDeep keeps lists and their entries, replaces other objects, and drops removed keys", () => {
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

test("a record taken from a view before a change keeps its old values", () => {
  const store = new Store(ledger(), { guard: "throw" });
  const issue = store.createIssue({ title: "Fix it" });
  store.update(issue, (draft) => {
    draft.delegated = { child: "web", issue: "", state: "", error: "" };
  });
  const prior = issue.delegated;
  store.update(issue, (draft) => {
    draft.delegated = { child: "api", issue: "I-9", state: "", error: "" };
  });
  assert.equal(prior.child, "web");
  assert.equal(issue.delegated.child, "api");
});

test("the guard's mode comes from FACTORY_LEDGER_GUARD, warn by default", () => {
  assert.equal(guardMode({}), "warn");
  assert.equal(guardMode({ FACTORY_LEDGER_GUARD: "allow" }), "allow");
  assert.equal(guardMode({ FACTORY_LEDGER_GUARD: "throw" }), "throw");
  assert.equal(guardMode({ FACTORY_LEDGER_GUARD: "record" }), "record");
  assert.equal(guardMode({ FACTORY_LEDGER_GUARD: "nonsense" }), "warn");
  assert.equal(new Views({ mode: "throw" }).plain(null), null);
});

test("a draft is changed privately, written with update, and refreshed", () => {
  const dir = ledger();
  const store = new Store(dir, { guard: "throw" });
  const issue = store.createIssue({ title: "Fix it" });
  const draft = store.draft(issue.id);
  draft.plan = "Step one.";
  draft.attempts += 1;
  assert.equal(issue.plan, "", "nothing shows before the write");
  store.transition(draft, "triaging", "factory");
  assert.equal(issue.state, "triaging");
  assert.equal(issue.plan, "Step one.");
  assert.equal(draft.state, "triaging", "the draft holds what was written");
  assert.equal(draft.history.length, 2);
  draft.plan = "Step two.";
  store.update(draft);
  assert.equal(new Store(dir).getIssue(issue.id).plan, "Step two.");
  assert.equal(store.draft("I-9999"), null);
});

test("a draft of an issue that changed since is refused", () => {
  const store = new Store(ledger(), { guard: "throw" });
  const issue = store.createIssue({ title: "Fix it" });
  const draft = store.draft(issue);
  store.transition(issue, "triaging", "factory");
  draft.plan = "stale";
  assert.throws(() => store.update(draft), /I-0001 changed since it was read: it is triaging now/);
  assert.equal(issue.plan, "");
  const fresh = store.draft(issue);
  fresh.plan = "current";
  store.update(fresh);
  assert.equal(issue.plan, "current");
});

test("a draft of a draft is the same draft", () => {
  const store = new Store(ledger(), { guard: "throw" });
  const issue = store.createIssue({ title: "Fix it" });
  const draft = store.draft(issue);
  draft.plan = "in progress";
  assert.equal(store.draft(draft), draft);
  assert.equal(store.draft(draft).plan, "in progress");
});

test("warn lets a write through and names its place once", (t) => {
  const store = new Store(ledger(), { guard: "warn" });
  const issue = store.createIssue({ title: "Fix it" });
  const said = [];
  t.mock.method(console, "warn", (line) => said.push(line));
  for (const plan of ["one", "two"]) issue.plan = plan;
  assert.equal(issue.plan, "two");
  assert.equal(said.length, 1);
  assert.match(said[0], /I-0001 "plan" was changed outside the store at .*views\.test\.mjs/);
});
