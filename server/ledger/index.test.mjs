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

// Writes an issue the way an older factory did: created in "proposed".
function oldProposal(store, fields) {
  return store.createIssue({ ...fields, state: "proposed", by: "factory" });
}

test("a new issue starts waiting for triage, and nothing waits to be accepted", () => {
  const store = new Store(ledger());
  assert.equal(store.createIssue({ title: "Fix it" }).state, "queued");
  assert.equal(STATES[0], "queued");
  assert.ok(!STATES.includes("proposed"));
  assert.ok(!HUMAN_STATES.includes("proposed"));
  assert.throws(() => store.transition(store.createIssue({ title: "Again" }), "proposed", "human"), /unknown issue state: proposed/);
});

test("an older ledger's proposed issues load as queued, a workflow edit as ready, and stay migrated", () => {
  const dir = ledger();
  const old = new Store(dir);
  const finding = oldProposal(old, { title: "Quote the branch name", source: "audit:security", severity: "high", fingerprint: "quote-branch" });
  const imported = oldProposal(old, {
    title: "Crash on empty input", source: "github",
    external: { connector: "issues", type: "github", project: "acme/widgets", id: "7", url: "", author: "stranger", trusted: false, reported: "" },
  });
  const adapt = oldProposal(old, { title: "Adapt the factory workflows", source: "init", type: "flows", plan: "Adapt them.", risk: 10 });
  const untouched = old.createIssue({ title: "Already queued" });

  const store = new Store(dir);
  assert.equal(store.getIssue(finding.id).state, "queued");
  assert.equal(store.getIssue(imported.id).state, "queued");
  assert.equal(store.getIssue(imported.id).external.trusted, false, "an untrusted import stays untrusted");
  assert.equal(store.getIssue(adapt.id).state, "ready", "a workflow edit has no triage");
  assert.deepEqual(store.getIssue(finding.id).history.map((entry) => [entry.from, entry.to, entry.by]), [["", "proposed", "factory"], ["proposed", "queued", "factory"]]);
  assert.match(store.getIssue(finding.id).history[1].note, /sent to triage/);
  assert.equal(store.getIssue(untouched.id).history.length, 1, "other issues are not touched");
  assert.match(readFileSync(join(dir, "issues", `${finding.id}.md`), "utf8"), /queued/);

  // Written back once: the next start reads the migrated issues as they are.
  const again = new Store(dir);
  assert.deepEqual([finding, imported, adapt].map((issue) => again.getIssue(issue.id).state), ["queued", "queued", "ready"]);
  assert.equal(again.getIssue(finding.id).history.length, 2);
  const rows = again.history.read().filter((row) => row.issue === finding.id);
  assert.deepEqual(rows.map((row) => row.to), ["proposed", "queued"]);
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
      note: "risk 2 is within your threshold, agent recommends merging, guardrails pass: merging without review" },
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
  store.logDispatch({ at, kind: "run", def: "review_merge", run_id: "r1", issue: issue.id, stage: "merge", note: "merge (check only)" });
  store.logDispatch({ at, kind: "run", def: "build", run_id: "r0", issue: issue.id, stage: "build" });
  issue.runs.push({ run_id: "r0", def: "build", started_at: at, status: "succeeded" });
  issue.runs.push({ run_id: "r1", def: "review_merge", started_at: at, status: "running", label: "merge (check only)" });
  store.saveIssue(issue);
  assert.deepEqual(new Store(dir).getIssue(issue.id).runs, issue.runs);
});
