// startStage claims an issue before the worker accepts; a concurrency-limit
// refusal must put it back with no history for that attempt.

import assert from "node:assert/strict";
import { test } from "node:test";

import { WorkerBusy } from "../workers/index.mjs";
import { STAGES, startStage } from "./stages.mjs";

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
