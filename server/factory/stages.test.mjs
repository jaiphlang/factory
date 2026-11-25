// startStage claims an issue before the worker accepts; a concurrency-limit
// refusal must put it back with no history for that attempt.

import assert from "node:assert/strict";
import { test } from "node:test";

import { WorkerBusy } from "../workers/index.mjs";
import { STAGES, backlog, nextToMerge, referencedIssues, startFloorBuilds, startStage, startWaiting } from "./stages.mjs";

function fakeFactory(dispatch, active = []) {
  const factory = {
    config: { maxConcurrent: 4 },
    store: {
      state: { active },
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

// Just enough of the factory for startWaiting: it records what it started.
// `workers` stands for the worker's slots: a start past them is refused as
// at the concurrency limit, as the real worker does.
function queueFactory(issues, { slots = 1, budget = Infinity, workers = Infinity, maxConcurrent = 4, percent } = {}) {
  const started = [];
  const factory = {
    config: { maxConcurrent },
    policy: { max_parallel_builds: slots, ...(percent === undefined ? {} : { build_floor_percent: percent }) },
    budget: () => ({ exhausted: started.length >= budget }),
    waitingFor: (issue) => (issue.after && issues.find((other) => other.id === issue.after)?.state !== "done" ? issue.after : null),
    async startStage(stage, issue) {
      const running = issues.filter((other) => ["triaging", "building"].includes(other.state)).length;
      if (running >= workers) throw new WorkerBusy("worker is at its concurrency limit");
      started.push(`${stage} ${issue.id}`);
      issue.state = STAGES[stage].during;
    },
  };
  return { factory, started };
}

// The order one tick starts issues in: builds up to the floor, then the
// rest; a busy worker ends the tick.
async function tick(factory, issues) {
  try {
    await startFloorBuilds(factory, issues, true);
    await startWaiting(factory, issues, true);
  } catch (error) {
    if (!(error instanceof WorkerBusy)) throw error;
  }
}

const line = (state, count, from = 1) => Array.from({ length: count }, (_, index) => ({ id: `I-${state[0]}${from + index}`, state }));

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

test("with every slot free, builds take the floor and the rest goes to triage", async () => {
  const issues = [...line("ready", 4), ...line("queued", 4)];
  const { factory, started } = queueFactory(issues, { slots: 4, workers: 4, maxConcurrent: 4, percent: 50 });
  await tick(factory, issues);
  assert.deepEqual(started, ["build I-r1", "build I-r2", "triage I-q1", "triage I-q2"]);
});

test("a slot freed while builds are at the floor goes to waiting triage", async () => {
  const issues = [...line("building", 2), ...line("triaging", 2), ...line("ready", 2, 3), ...line("queued", 1)];
  const { factory, started } = queueFactory(issues, { slots: 4, workers: 4, maxConcurrent: 4, percent: 50 });
  issues[2].state = "plan_review";
  await tick(factory, issues);
  assert.deepEqual(started, ["triage I-q1"]);

  issues[0].state = "built";
  await tick(factory, issues);
  assert.deepEqual(started, ["triage I-q1", "build I-r3"], "below the floor, the freed slot goes to a build");
});

test("with no other work waiting, builds fill every slot", async () => {
  const issues = line("ready", 6);
  const { factory, started } = queueFactory(issues, { slots: 4, workers: 4, maxConcurrent: 4, percent: 25 });
  await tick(factory, issues);
  assert.deepEqual(started, ["build I-r1", "build I-r2", "build I-r3", "build I-r4"]);
});

test("with nothing to build, no slot is kept for builds", async () => {
  const issues = line("queued", 5);
  const { factory, started } = queueFactory(issues, { slots: 4, workers: 4, maxConcurrent: 4, percent: 100 });
  await tick(factory, issues);
  assert.deepEqual(started, ["triage I-q1", "triage I-q2", "triage I-q3", "triage I-q4"]);
});

test("a floor of 0 keeps no build slot; 100 keeps them all; a small share keeps at least one", async () => {
  const run = async (percent, maxConcurrent = 4) => {
    const issues = [...line("ready", 4), ...line("queued", 4)];
    const { factory, started } = queueFactory(issues, { slots: 4, workers: 4, maxConcurrent, percent });
    await tick(factory, issues);
    return started.filter((entry) => entry.startsWith("build")).length;
  };
  assert.equal(await run(0), 0);
  assert.equal(await run(100), 4);
  assert.equal(await run(1), 1);
  assert.equal(await run(30), 2, "the floor rounds up");
  assert.equal(await run(100, 8), 4, "builds never pass max_parallel_builds");
});

test("without build_floor_percent the floor is half the slots", async () => {
  const issues = [...line("ready", 4), ...line("queued", 4)];
  const { factory, started } = queueFactory(issues, { slots: 4, workers: 4, maxConcurrent: 4 });
  await tick(factory, issues);
  assert.deepEqual(started, ["build I-r1", "build I-r2", "triage I-q1", "triage I-q2"]);
});

const running = (issue, stage) => ({ run_id: `r-${issue}`, issue, stage, role: "agent" });

test("long stages stop one slot short; triage still starts", async () => {
  const active = ["I-1", "I-2", "I-3"].map((id) => running(id, "build"));
  let dispatched = 0;
  const factory = fakeFactory(async () => ({ run_id: `r${(dispatched += 1)}` }), active);
  const build = issueAt("ready");
  await startStage(factory, "build", build);
  assert.equal(dispatched, 0, "the fourth slot is kept for short work");
  assert.equal(build.state, "ready");
  const triage = { ...issueAt("queued"), id: "I-9" };
  await startStage(factory, "triage", triage);
  assert.equal(triage.state, "triaging");
  assert.equal(dispatched, 1);
});

test("the waiting note names the occupying issues and is written once", async () => {
  const active = ["I-1", "I-2", "I-3"].map((id) => running(id, "build"));
  const factory = fakeFactory(async () => ({ run_id: "r" }), active);
  let saves = 0;
  factory.store.saveIssue = () => (saves += 1);
  const issue = issueAt("built");
  await startStage(factory, "review", issue);
  await startStage(factory, "review", issue);
  assert.equal(issue.waiting, "waiting for a free agent slot: 3 of 4 in use by I-1, I-2, I-3");
  assert.equal(saves, 1);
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
  assert.match(issue.waiting, /^waiting for a free agent slot: 1 of 4 in use by I-7$/);
  busy = false;
  await startStage(factory, "triage", issue);
  assert.equal(issue.waiting, undefined);
});

test("a submitted patch, which skips the build, waits for its dependency before the merge step", () => {
  const issues = [
    { id: "I-1", state: "ready" },
    { id: "I-2", state: "reviewed", type: "patch", priority: "high", after: "I-1" },
    { id: "I-3", state: "reviewed", after: "I-1" },
  ];
  const { factory } = queueFactory(issues);
  assert.equal(nextToMerge(factory, issues).id, "I-3", "a built issue waited for its dependency before its build");
  issues[1].after = "";
  assert.equal(nextToMerge(factory, issues).id, "I-2");
});

test("an approved stale patch is replayed before unapproved ones, at every priority", () => {
  const issues = [
    { id: "I-1", state: "reviewed", priority: "high" },
    { id: "I-2", state: "reviewed", priority: "low", approved_patch_id: "p2" },
    { id: "I-3", state: "reviewed", priority: "normal" },
  ];
  const { factory } = queueFactory(issues);
  assert.equal(nextToMerge(factory, issues).id, "I-2", "approved low priority goes before unapproved high");
  issues[1].state = "approved";
  assert.equal(nextToMerge(factory, issues).id, "I-1", "without an approved replay: priority");
});

test("inside each merge group the order is priority, then age", () => {
  const issues = [
    { id: "I-1", state: "reviewed", priority: "low", approved_patch_id: "a" },
    { id: "I-2", state: "reviewed", priority: "high", approved_patch_id: "b" },
    { id: "I-3", state: "reviewed", priority: "high", approved_patch_id: "c" },
    { id: "I-4", state: "reviewed", priority: "high" },
  ];
  const { factory } = queueFactory(issues);
  const order = [];
  while (issues.length) {
    const next = nextToMerge(factory, issues);
    if (!next) break;
    order.push(next.id);
    issues.splice(issues.indexOf(next), 1);
  }
  assert.deepEqual(order, ["I-2", "I-3", "I-1", "I-4"]);
});
