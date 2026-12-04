// A load failure opens one workflow edit, however many ticks see it; a new
// error updates it, and it closes once the workflows load again.

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Store } from "../ledger/index.mjs";
import { Worker, Workers } from "../workers/index.mjs";
import { applyFlowChanges, loadIssue, refreshDelay, watchWorkflows } from "./workflows.mjs";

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
  await factory.store.transition(issue, "rejected", "human", "I will pull and restart");
  for (let tick = 0; tick < 3; tick += 1) await watchWorkflows(factory);
  assert.equal(factory.store.listIssues().length, 1);
});

test("an issue being built is told, not closed, when the workflows load again", async () => {
  const problems = { current: [{ ...fallback("t1", "E_PARSE"), kind: "reload" }] };
  const factory = fakeFactory(problems);
  await watchWorkflows(factory);
  const [issue] = factory.store.listIssues();
  assert.match(issue.plan, /keeps serving the workflows it had loaded/);
  await factory.store.transition(issue, "building", "factory", "build started");
  problems.current = [];
  await watchWorkflows(factory);
  assert.equal(factory.store.getIssue(issue.id).state, "building");
  assert.match(factory.store.getIssue(issue.id).thread.at(-1).text, /load again/);
});

test("a host worker on the shipped workflows asks for a fix in the same one issue", async () => {
  const problems = { current: [{ ...fallback("t1", "E_PARSE"), kind: "shipped", role: "host", label: "host worker", commit: "" }] };
  const factory = fakeFactory(problems);
  await watchWorkflows(factory);
  await watchWorkflows(factory);
  const issues = factory.store.listIssues();
  assert.equal(issues.length, 1);
  assert.match(issues[0].plan, /no earlier commit's workflows load, so it serves the workflows shipped with this installation, for syncing and landing only/);
});

test("a failed agent refresh is tried again with a growing delay; runs in flight stay on the old container", async (t) => {
  const MINUTE = 60 * 1000;
  let failures = 3;
  const started = [];
  t.mock.method(Worker.prototype, "start", async function () {
    started.push(this);
    if (failures > 0) {
      failures -= 1;
      this.error = "The agent worker (container) could not start: E_PARSE flows/x.jh.";
      throw new Error("exited before listening");
    }
    this.url = "http://127.0.0.1:1";
    this.child = {};
  });
  t.mock.method(Worker.prototype, "stop", async function () { this.child = null; });
  const workers = new Workers({ isolation: "docker", env: {}, stateDir: "/nonexistent", cloneDir: "/nonexistent/clone", flowsRel: "flows" });
  const old = workers.agent;
  Object.assign(old, { url: "http://127.0.0.1:2", child: {} });
  let tree = "t1";
  t.mock.method(workers, "flowsTree", () => tree);
  let reads = 0;
  const factory = {
    workers,
    flowsChanged: true,
    refresh: null,
    store: { state: { active: [{ run_id: "run-a", role: "agent" }] } },
    log() {},
    loadDefs: async () => { reads += 1; return []; },
  };
  const t0 = Date.parse("2026-11-24T12:00:00Z");

  await applyFlowChanges(factory, t0);
  assert.equal(factory.flowsChanged, true, "the request stays until a fresh container starts");
  assert.deepEqual({ attempts: factory.refresh.attempts, next: factory.refresh.next }, { attempts: 1, next: t0 + MINUTE });
  assert.equal(workers.agent, old, "the old container keeps its runs");
  assert.ok(old.reloadFailed, "the status says it keeps the workflows it had");

  await applyFlowChanges(factory, t0 + 30 * 1000);
  assert.equal(started.length, 1, "not tried again before the delay");
  await applyFlowChanges(factory, t0 + MINUTE);
  assert.deepEqual({ attempts: factory.refresh.attempts, next: factory.refresh.next }, { attempts: 2, next: t0 + 3 * MINUTE });

  // The workflows change again: tried at once, with the delay from the start.
  tree = "t2";
  await applyFlowChanges(factory, t0 + 90 * 1000);
  assert.equal(started.length, 3);
  assert.deepEqual({ attempts: factory.refresh.attempts, next: factory.refresh.next }, { attempts: 1, next: t0 + 150 * 1000 });
  assert.equal(reads, 0);

  // A later tick: this time it starts.
  await applyFlowChanges(factory, t0 + 150 * 1000);
  assert.equal(started.length, 4);
  assert.equal(factory.flowsChanged, false);
  assert.equal(factory.refresh, null);
  assert.equal(reads, 1, "the defs are read once the fresh container serves them");
  assert.notEqual(workers.agent, old);
  assert.equal(workers.byRun({ role: "agent", run_id: "run-a" }), old, "the run in flight finishes on the old container");
  assert.equal(workers.for("build"), workers.agent, "new work goes to the fresh one");
});

test("the delay between agent refresh tries grows to 15 minutes", () => {
  assert.deepEqual([1, 2, 3, 4, 5, 9].map((attempt) => refreshDelay(attempt) / 60000), [1, 2, 4, 8, 15, 15]);
});
