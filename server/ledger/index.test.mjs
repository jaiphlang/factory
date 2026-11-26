import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { HUMAN_STATES, STATES, Store } from "./index.mjs";

const dirs = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function ledger() {
  const dir = mkdtempSync(join(tmpdir(), "factory-ledger-"));
  dirs.push(dir);
  return dir;
}

test("a new issue starts waiting for triage, and nothing waits to be accepted", () => {
  const store = new Store(ledger());
  assert.equal(store.createIssue({ title: "Fix it" }).state, "queued");
  assert.equal(STATES[0], "queued");
  assert.ok(!STATES.includes("proposed"));
  assert.ok(!HUMAN_STATES.includes("proposed"));
  assert.throws(() => store.transition(store.createIssue({ title: "Again" }), "proposed", "human"), /unknown issue state: proposed/);
});

test("the constructor does not migrate a proposed issue", () => {
  const dir = ledger();
  const store = new Store(dir);
  const issue = store.createIssue({ title: "Waiting to be accepted", state: "proposed", by: "factory" });
  assert.equal(new Store(dir).getIssue(issue.id).state, "proposed");
});

test("a field-change history row reloads with its field, and older rows have none", () => {
  const dir = ledger();
  const store = new Store(dir);
  const issue = store.createIssue({ title: "Fix it" });
  issue.history.push({
    at: new Date().toISOString(), by: "human", field: "priority", from: "medium", to: "low", note: "priority medium → low",
  });
  store.saveIssue(issue);
  const loaded = new Store(dir).getIssue(issue.id);
  assert.equal(loaded.history[0].field, undefined);
  const change = loaded.history.find((entry) => entry.to === "low");
  assert.equal(change.field, "priority");
  assert.equal(change.from, "medium");
  assert.equal(change.by, "human");
});

test("an auto-merge Approved note is still a state change after reload", () => {
  const dir = ledger();
  const store = new Store(dir);
  const issue = store.createIssue({ title: "Merge it" });
  issue.history.push(
    { at: "2026-01-01T00:00:01Z", by: "triage", field: "risk", from: "", to: "2", note: "risk  → 2" },
    { at: "2026-01-01T00:00:02Z", from: "reviewed", to: "approved", by: "agent",
      note: "risk 2 is within your threshold, agent recommends landing, guardrails pass: landing without review" },
  );
  store.saveIssue(issue);
  const loaded = new Store(dir).getIssue(issue.id);
  const change = loaded.history.find((entry) => entry.note === "risk  → 2");
  const approved = loaded.history.find((entry) => entry.to === "approved");
  assert.equal(change.field, "risk");
  assert.equal(change.to, "2");
  assert.equal(approved.field, undefined);
  assert.equal(approved.by, "agent");
  assert.match(approved.note, /risk 2 is within your threshold/);
});

test("a run's label comes back from its dispatch note when the ledger is read again", () => {
  const dir = ledger();
  const store = new Store(dir);
  const issue = store.createIssue({ title: "Merge it" });
  const at = new Date().toISOString();
  store.logDispatch({ at, kind: "run", def: "review_merge", run_id: "r1", issue: issue.id, stage: "merge", note: "check-only" });
  store.logDispatch({ at, kind: "run", def: "build", run_id: "r0", issue: issue.id, stage: "build" });
  issue.runs.push({ run_id: "r0", def: "build", started_at: at, status: "succeeded" });
  issue.runs.push({ run_id: "r1", def: "review_merge", started_at: at, status: "running", label: "check-only" });
  store.saveIssue(issue);
  assert.deepEqual(new Store(dir).getIssue(issue.id).runs, issue.runs);
});
