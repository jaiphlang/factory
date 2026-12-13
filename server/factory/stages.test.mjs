// startStage claims an issue before the worker accepts; a concurrency-limit
// refusal must put it back with no history for that attempt.

import assert from "node:assert/strict";
import { test } from "node:test";

import { WorkerBusy } from "../workers/index.mjs";
import { STAGES, backlog, referencedIssues, stageCall, stageKey, startStage } from "./stages.mjs";
import { updateInPlace } from "../core/recipe.mjs";

function fakeFactory(dispatch, active = []) {
  const factory = {
    config: { maxConcurrent: 4 },
    store: {
      state: { active },
      saveIssue() {},
      update(ref, recipe, options) { const target = updateInPlace((id) => this.getIssue?.(id), ref, recipe, options); this.saveIssue?.(target); return target; },
      draft(ref) { return typeof ref === "string" ? this.getIssue?.(ref) : ref; },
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

test("a def the workflows lack: the issue waits with one note, no history and no error", async () => {
  const factory = fakeFactory(async () => assert.fail("a missing def is never called"));
  factory.stageCall = (_stage, issue) => ["triage", { id: issue.id }];
  factory.defParams = { build: [] };
  factory.log = () => {};
  const issue = issueAt("queued");
  await startStage(factory, "triage", issue);
  await startStage(factory, "triage", issue);
  assert.equal(issue.state, "queued");
  assert.match(issue.waiting, /waiting for the workflows to have the triage def/);
  assert.deepEqual(issue.history, [{ note: "created" }]);
  assert.deepEqual([...factory.missingDefs], ["triage"]);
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

const running = (issue, stage) => ({ run_id: `r-${issue}`, issue, stage, role: "agent" });

test("the waiting note names the occupying issues and is written once", async () => {
  const active = ["I-1", "I-2", "I-3", "I-4"].map((id) => running(id, "build"));
  const factory = fakeFactory(async () => {
    throw new WorkerBusy("worker is at its concurrency limit");
  }, active);
  const issue = issueAt("built");
  await assert.rejects(() => startStage(factory, "review", issue), WorkerBusy);
  let saves = 0;
  factory.store.saveIssue = () => (saves += 1);
  await assert.rejects(() => startStage(factory, "review", issue), WorkerBusy);
  assert.equal(issue.waiting, "waiting for an agent slot: 4 of 4 in use by I-1, I-2, I-3, I-4");
  assert.equal(saves, 2, "the claim and its undo; the note itself is not written again");
  assert.deepEqual(issue.history, [{ note: "created" }]);
});

test("a refused start is a wait: the note is kept and cleared once it starts", async () => {
  let busy = true;
  const factory = fakeFactory(async () => {
    if (busy) throw new WorkerBusy("worker is at its concurrency limit");
    return { run_id: "r1" };
  }, [running("I-7", "triage")]);
  const issue = issueAt("queued");
  await assert.rejects(() => startStage(factory, "triage", issue), WorkerBusy);
  assert.match(issue.waiting, /^waiting for an agent slot: 1 of 4 in use by I-7$/);
  busy = false;
  await startStage(factory, "triage", issue);
  assert.equal(issue.waiting, undefined);
});

test("the agent review gets the builder's patch at its base and its tests outcome; Integrate is never started for one issue", async () => {
  const issue = { id: "I-1", title: "t", plan: "### Goal\nDo it.", body: "", type: "change", tier: "quick", effort: "low", patch: { base_sha: "abc", check: "passed" } };
  const factory = {
    forAgent: (text) => text,
    handoff: (_issue, def) => `/handoff/${def}.patch`,
    referencedIssues: () => "",
    withRequests: (_issue, text) => text,
  };
  const [def, args] = await stageCall(factory, "review", issue);
  assert.equal(def, "review");
  assert.deepEqual(Object.keys(args), ["id", "title", "plan", "patch", "base_sha", "tests", "tier", "effort"]);
  assert.equal(args.patch, "/handoff/review.patch");
  assert.equal(args.base_sha, "abc");
  assert.equal(args.tests, "passed");
  assert.equal((await stageCall(factory, "review", { ...issue, patch: { base_sha: "abc" } }))[1].tests, "not run");
  const skipped = { ...issue, patch: { base_sha: "abc", check: "not_run", check_reason: "the full check runs in Integrate (package.json changed)" } };
  assert.equal((await stageCall(factory, "review", skipped))[1].tests,
    "Tests run in Integrate: the full check runs in Integrate (package.json changed)");
  await assert.rejects(async () => stageCall(factory, "check", issue), /Integrate takes approved patches as a batch/);
  assert.deepEqual(await stageCall(factory, "land", { ...issue, landing: { base_sha: "b0", commit: "c1" } }), ["validate_landed", { id: "I-1", base_sha: "b0" }]);
  assert.equal(stageKey("merge"), "check"); // stored stage id
  assert.equal(STAGES.check.from, "approved");
  assert.equal(STAGES.check.during, "merging");
  assert.equal(STAGES.review.from, "built");
});
