// A load failure opens one workflow edit, however many ticks see it; a new
// error updates it, and it closes once the workflows load again.

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Store } from "../ledger/index.mjs";
import { loadIssue, watchWorkflows } from "./workflows.mjs";

function fakeFactory(problems) {
  const factory = {
    config: { flowsRel: ".jaiph/factory/flows" },
    store: new Store(join(mkdtempSync(join(tmpdir(), "factory-load-")), "ledger")),
    repo: { head: () => "c".repeat(40) },
    workers: { problems: () => problems.current, recover: async () => false },
    log() {},
    loadDefs: async () => [],
  };
  factory.loadIssue = () => loadIssue(factory);
  return factory;
}

const fallback = (tree, error) => ({ role: "agent", label: "agent worker (container)", kind: "fallback", commit: "a".repeat(40), failed: "b".repeat(40), tree, error });

test("one issue per load failure, updated while unstarted, closed on recovery", async () => {
  const problems = { current: [fallback("t1", "E_ENV_MISSING script x (flows/chaos.jh) uses NEW_KEY")] };
  const factory = fakeFactory(problems);
  for (let tick = 0; tick < 5; tick += 1) await watchWorkflows(factory);
  const issues = factory.store.listIssues();
  assert.equal(issues.length, 1);
  const [issue] = issues;
  assert.equal(issue.type, "flows", "a workflow edit, so an agent may change .jaiph/ and a human approves it");
  assert.equal(issue.state, "ready");
  assert.match(issue.plan, /serves the workflows of aaaaaaaaaa, the last commit whose workflows loaded/);
  assert.match(issue.plan, /E_ENV_MISSING script x \(flows\/chaos.jh\) uses NEW_KEY/);

  // The workflows change and still fail: the same issue, with the new error.
  problems.current = [fallback("t2", "E_PARSE flows/factory.jh:3:1")];
  await watchWorkflows(factory);
  await watchWorkflows(factory);
  assert.equal(factory.store.listIssues().length, 1);
  assert.match(factory.store.getIssue(issue.id).plan, /E_PARSE/);

  // A worker down is not a load failure, and not a recovery.
  problems.current = [{ role: "agent", label: "agent worker (container)", kind: "down", error: "The worker image x is not on this machine." }];
  await watchWorkflows(factory);
  assert.equal(factory.store.getIssue(issue.id).state, "ready", "a worker that is down says nothing about the workflows");

  problems.current = [];
  await watchWorkflows(factory);
  assert.equal(factory.store.getIssue(issue.id).state, "rejected", "nothing to fix once the workflows load again");
  assert.equal(factory.store.state.workflows_load, undefined);
  assert.equal(factory.loadIssue(), null);
});

test("a human who closes the issue is not asked again for the same workflows", async () => {
  const problems = { current: [fallback("t1", "E_PARSE")] };
  const factory = fakeFactory(problems);
  await watchWorkflows(factory);
  const [issue] = factory.store.listIssues();
  factory.store.transition(issue, "rejected", "human", "I will pull and restart");
  for (let tick = 0; tick < 3; tick += 1) await watchWorkflows(factory);
  assert.equal(factory.store.listIssues().length, 1);
});

test("an issue being built is told, not closed, when the workflows load again", async () => {
  const problems = { current: [{ ...fallback("t1", "E_PARSE"), kind: "reload" }] };
  const factory = fakeFactory(problems);
  await watchWorkflows(factory);
  const [issue] = factory.store.listIssues();
  assert.match(issue.plan, /keeps serving the workflows it had loaded/);
  factory.store.transition(issue, "building", "factory", "build started");
  problems.current = [];
  await watchWorkflows(factory);
  assert.equal(factory.store.getIssue(issue.id).state, "building");
  assert.match(factory.store.getIssue(issue.id).thread.at(-1).text, /load again/);
});
