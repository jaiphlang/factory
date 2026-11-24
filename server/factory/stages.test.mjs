// startStage claims an issue before the worker accepts; a concurrency-limit
// refusal must put it back with no history for that attempt.

import assert from "node:assert/strict";
import { test } from "node:test";

import { WorkerBusy } from "../workers/index.mjs";
import { STAGES, backlog, referencedIssues, startStage, startWaiting } from "./stages.mjs";

function fakeFactory(dispatch) {
  const factory = {
    store: {
      saveIssue() {},
      transition(issue, to, by, note) {
        issue.history.push({ from: issue.state, to, by, note });
        issue.state = to;
      },
    },
    stageCall: (_stage, issue) => ["def", { id: issue.id }],
    dispatch,
  };
  return factory;
}

const issueAt = (state) => ({ id: "I-0001", state, attempts: 0, runs: [], history: [{ note: "created" }] });

test("a busy dispatch leaves the issue in its prior state with no new history", async () => {
  const factory = fakeFactory(async () => {
    throw new WorkerBusy("worker is at its concurrency limit");
  });
  for (const [stage, { from }] of Object.entries(STAGES)) {
    const issue = issueAt(from);
    await assert.rejects(() => startStage(factory, stage, issue), WorkerBusy);
    assert.equal(issue.state, from);
    assert.deepEqual(issue.history, [{ note: "created" }]);
    assert.equal(issue.runs.length, 0);
  }
});

test("a successful start records starting and stays in flight", async () => {
  const factory = fakeFactory(async () => ({ run_id: "r1" }));
  const issue = issueAt("queued");
  await startStage(factory, "triage", issue);
  assert.equal(issue.state, "triaging");
  assert.equal(issue.history.at(-1).note, "starting triage");
  assert.equal(issue.runs[0].run_id, "r1");
});

test("a real start failure still records starting and could not start", async () => {
  const factory = fakeFactory(async () => {
    throw new Error("worker unreachable");
  });
  const issue = issueAt("queued");
  await assert.rejects(() => startStage(factory, "triage", issue), /worker unreachable/);
  assert.equal(issue.state, "queued");
  assert.equal(issue.history.at(-2).note, "starting triage");
  assert.equal(issue.history.at(-2).from, "queued");
  assert.equal(issue.history.at(-2).to, "triaging");
  assert.equal(issue.history.at(-1).note, "could not start triage: worker unreachable");
  assert.equal(issue.history.at(-1).from, "triaging");
  assert.equal(issue.history.at(-1).to, "queued");
});

// Just enough of the factory for startWaiting: it records what it started.
function queueFactory(issues, { slots = 1, budget = Infinity } = {}) {
  const started = [];
  const factory = {
    policy: { max_parallel_builds: slots },
    budget: () => ({ exhausted: started.length >= budget }),
    waitingFor: (issue) => (issue.after && issues.find((other) => other.id === issue.after)?.state !== "done" ? issue.after : null),
    async startStage(stage, issue) {
      started.push(`${stage} ${issue.id}`);
      issue.state = STAGES[stage].during;
    },
  };
  return { factory, started };
}

test("waiting issues start high, then medium, then low, oldest first within a priority", async () => {
  const issues = [
    { id: "I-1", state: "queued", priority: "low" },
    { id: "I-2", state: "queued" },
    { id: "I-3", state: "queued", priority: "high" },
    { id: "I-4", state: "queued", priority: "medium" },
    { id: "I-5", state: "queued", priority: "high" },
  ];
  const { factory, started } = queueFactory(issues, { budget: 3 });
  await startWaiting(factory, issues, true);
  assert.deepEqual(started, ["triage I-3", "triage I-5", "triage I-2"]);
});

test("the build slot goes to the highest priority, never to an issue still waiting for another", async () => {
  const issues = [
    { id: "I-1", state: "ready", priority: "low" },
    { id: "I-2", state: "ready", priority: "medium" },
    { id: "I-3", state: "ready", priority: "high", after: "I-1" },
    { id: "I-4", state: "building", priority: "low" },
  ];
  const { factory, started } = queueFactory(issues, { slots: 2 });
  await startWaiting(factory, issues, true);
  assert.deepEqual(started, ["build I-2"], "one slot is taken by the running low-priority build, which keeps running");
  assert.equal(issues[3].state, "building");

  issues[3].state = "done";
  issues[1].state = "done";
  await startWaiting(factory, issues, true);
  assert.deepEqual(started, ["build I-2", "build I-1"], "a high-priority issue waits for its dependency, which builds first");
});

test("built patches are reviewed in parallel, or go to the merge step when the workflows have no review_patch", async () => {
  const issues = [
    { id: "I-1", state: "built" },
    { id: "I-2", state: "built" },
    { id: "I-3", state: "built" },
  ];
  const { factory, started } = queueFactory(issues, { slots: 2 });
  factory.defParams = { review_patch: [], review_merge: [] };
  await startWaiting(factory, issues, true);
  assert.deepEqual(started, ["review I-1", "review I-2"], "up to max_parallel_builds reviews at once");
  assert.equal(issues[2].state, "built");

  const old = [{ id: "I-4", state: "built", history: [] }];
  const legacy = queueFactory(old);
  legacy.factory.defParams = { review_merge: [] };
  legacy.factory.store = { transition: (issue, to) => { issue.state = to; } };
  await startWaiting(legacy.factory, old, true);
  assert.deepEqual(legacy.started, []);
  assert.equal(old[0].state, "reviewed", "the merge step reviews it, as before the separate review");
});

const CANARY = "CANARY-PRIVATE-TEXT";
const STATES = ["queued", "needs_info", "plan_review", "ready", "delegated"];

function backlogFactory() {
  const issues = STATES.map((state, i) => ({
    id: `I-01${i}0`, state, title: `Title ${state}`, summary: CANARY, body: CANARY, plan: CANARY, thread: [],
  }));
  return { store: { listIssues: () => issues, getIssue: (id) => issues.find((other) => other.id === id) }, issues };
}

test("backlog of an untrusted external issue lists titles and withholds text", () => {
  const { store, issues } = backlogFactory();
  const text = backlog({ store }, { id: "I-0999", external: { trusted: false } });
  assert.ok(!text.includes(CANARY));
  for (const other of issues) assert.ok(text.includes(`- ${other.id} [${other.state}] ${other.title}`));
  assert.match(text, /withheld for this request/);
  assert.ok(!backlog({ store }, { id: "I-0999", untrusted: "I-0001" }).includes(CANARY));
});

test("backlog of a trusted issue still includes the text", () => {
  const { store } = backlogFactory();
  const text = backlog({ store }, { id: "I-0999", external: { trusted: true } });
  assert.ok(text.includes(CANARY));
  assert.ok(!/withheld/.test(text));
});

test("triage of an untrusted issue gets no text of a referenced trusted issue", () => {
  const { store } = backlogFactory();
  const issue = { id: "I-0999", body: "see I-0100", thread: [], external: { trusted: false } };
  const hidden = referencedIssues({ store }, issue, true);
  assert.ok(hidden.includes("I-0100") && !hidden.includes(CANARY));
  assert.ok(referencedIssues({ store }, issue).includes(CANARY));
});
