import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

test("a new issue starts waiting for triage, and nothing waits to be accepted", async () => {
  const store = new Store(ledger());
  assert.equal((await store.createIssue({ title: "Fix it" })).state, "queued");
  assert.equal(STATES[0], "queued");
  assert.ok(!STATES.includes("proposed"));
  assert.ok(!HUMAN_STATES.includes("proposed"));
  await assert.rejects(async () => store.transition(await store.createIssue({ title: "Again" }), "proposed", "human"), /unknown issue state: proposed/);
});

test("the constructor does not migrate a proposed issue", async () => {
  const dir = ledger();
  const store = new Store(dir);
  const issue = await store.createIssue({ title: "Waiting to be accepted", state: "proposed", by: "factory" });
  assert.equal(new Store(dir).getIssue(issue.id).state, "proposed");
});

function plantSeverity(dir, id, severity) {
  const path = join(dir, "issues", `${id}.md`);
  writeFileSync(path, readFileSync(path, "utf8").replace(/\npriority: /, `\nseverity: ${JSON.stringify(severity)}\npriority: `));
}

test("an old severity header is dropped; open default-priority issues remap once", async () => {
  const dir = ledger();
  const store = new Store(dir);
  const open = await store.createIssue({ title: "Old finding" });
  const closed = await store.createIssue({ title: "Closed finding", state: "done" });
  const set = await store.createIssue({ title: "Already high", priority: "high" });
  const unknown = await store.createIssue({ title: "Unknown severity" });
  plantSeverity(dir, open.id, "high");
  plantSeverity(dir, closed.id, "critical");
  plantSeverity(dir, set.id, "critical");
  plantSeverity(dir, unknown.id, "urgent");

  const loaded = new Store(dir);
  const remapped = loaded.getIssue(open.id);
  assert.equal("severity" in remapped, false);
  assert.equal(remapped.priority, "high");
  const change = remapped.history.find((entry) => entry.field === "priority");
  assert.equal(change.note, "priority medium → high");
  assert.equal(change.by, "factory");
  assert.equal(/\nseverity: /.test(readFileSync(join(dir, "issues", `${open.id}.md`), "utf8")), false);

  assert.equal(loaded.getIssue(closed.id).priority, "medium");
  assert.equal(loaded.getIssue(closed.id).history.some((entry) => entry.field === "priority"), false);
  assert.equal("severity" in loaded.getIssue(closed.id), false);
  assert.equal(loaded.getIssue(set.id).priority, "high");
  assert.equal(loaded.getIssue(set.id).history.some((entry) => entry.field === "priority"), false);
  assert.equal(loaded.getIssue(unknown.id).priority, "medium");
  assert.equal(loaded.getIssue(unknown.id).history.some((entry) => entry.field === "priority"), false);

  const again = new Store(dir);
  assert.equal(again.getIssue(open.id).history.filter((entry) => entry.field === "priority").length, 1);
  assert.equal(again.getIssue(open.id).priority, "high");
});

test("a field-change history row reloads with its field, and older rows have none", async () => {
  const dir = ledger();
  const store = new Store(dir);
  const issue = await store.createIssue({ title: "Fix it" });
  await store.update(issue, (draft) => {
    draft.history.push({
    at: new Date().toISOString(), by: "human", field: "priority", from: "medium", to: "low", note: "priority medium → low",
  });
  });
  const loaded = new Store(dir).getIssue(issue.id);
  assert.equal(loaded.history[0].field, undefined);
  const change = loaded.history.find((entry) => entry.to === "low");
  assert.equal(change.field, "priority");
  assert.equal(change.from, "medium");
  assert.equal(change.by, "human");
});

test("an auto-merge Approved note is still a state change after reload", async () => {
  const dir = ledger();
  const store = new Store(dir);
  const issue = await store.createIssue({ title: "Merge it" });
  await store.update(issue, (draft) => {
    draft.history.push(
    { at: "2026-01-01T00:00:01Z", by: "triage", field: "risk", from: "", to: "2", note: "risk  → 2" },
    { at: "2026-01-01T00:00:02Z", from: "reviewed", to: "approved", by: "agent",
      note: "risk 2 is within your threshold, agent recommends landing, guardrails pass: landing without review" },
  );
  });
  const loaded = new Store(dir).getIssue(issue.id);
  const change = loaded.history.find((entry) => entry.note === "risk  → 2");
  const approved = loaded.history.find((entry) => entry.to === "approved");
  assert.equal(change.field, "risk");
  assert.equal(change.to, "2");
  assert.equal(approved.field, undefined);
  assert.equal(approved.by, "agent");
  assert.match(approved.note, /risk 2 is within your threshold/);
});

test("a run's label comes back from its dispatch note when the ledger is read again", async () => {
  const dir = ledger();
  const store = new Store(dir);
  const issue = await store.createIssue({ title: "Merge it" });
  const at = new Date().toISOString();
  await store.logDispatch({ at, kind: "run", def: "review_merge", run_id: "r1", issue: issue.id, stage: "check", note: "check-only" });
  await store.logDispatch({ at, kind: "run", def: "build", run_id: "r0", issue: issue.id, stage: "build" });
  await store.update(issue, (draft) => {
    draft.runs.push({ run_id: "r0", def: "build", started_at: at, status: "succeeded" });
    draft.runs.push({ run_id: "r1", def: "review_merge", started_at: at, status: "running", label: "check-only" });
  });
  assert.deepEqual(new Store(dir).getIssue(issue.id).runs, issue.runs);
});
