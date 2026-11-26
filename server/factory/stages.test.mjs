// startStage claims an issue before the worker accepts; a concurrency-limit
// refusal must put it back with no history for that attempt.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { WorkerBusy } from "../workers/index.mjs";
import { Repo } from "../workspace/index.mjs";
import { CHECK_ONLY, STAGES, backlog, nextToCheck, referencedIssues, stageCall, stageKey, startStage } from "./stages.mjs";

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

// Enough of the factory for nextToCheck: an issue waits for its `after`
// until that one is done.
const mergeFactory = (issues) => ({
  waitingFor: (issue) => (issue.after && issues.find((other) => other.id === issue.after)?.state !== "done" ? issue.after : null),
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

test("a submitted patch, which skips the build, waits for its dependency before the check", () => {
  const issues = [
    { id: "I-1", state: "ready" },
    { id: "I-2", state: "reviewed", type: "patch", priority: "high", after: "I-1" },
    { id: "I-3", state: "reviewed", after: "I-1" },
  ];
  const factory = mergeFactory(issues);
  assert.equal(nextToCheck(factory, issues).id, "I-3", "a built issue waited for its dependency before its build");
  issues[1].after = "";
  assert.equal(nextToCheck(factory, issues).id, "I-2");
});

test("an approved stale patch is replayed before unapproved ones, at every priority", () => {
  const issues = [
    { id: "I-1", state: "reviewed", priority: "high" },
    { id: "I-2", state: "reviewed", priority: "low", approved_patch_id: "p2" },
    { id: "I-3", state: "reviewed", priority: "normal" },
  ];
  const factory = mergeFactory(issues);
  assert.equal(nextToCheck(factory, issues).id, "I-2", "approved low priority goes before unapproved high");
  issues[1].state = "approved";
  assert.equal(nextToCheck(factory, issues).id, "I-1", "without an approved replay: priority");
});

test("inside each group the order is priority, then age", () => {
  const issues = [
    { id: "I-1", state: "reviewed", priority: "low", approved_patch_id: "a" },
    { id: "I-2", state: "reviewed", priority: "high", approved_patch_id: "b" },
    { id: "I-3", state: "reviewed", priority: "high", approved_patch_id: "c" },
    { id: "I-4", state: "reviewed", priority: "high" },
  ];
  const factory = mergeFactory(issues);
  const order = [];
  while (issues.length) {
    const next = nextToCheck(factory, issues);
    if (!next) break;
    order.push(next.id);
    issues.splice(issues.indexOf(next), 1);
  }
  assert.deepEqual(order, ["I-2", "I-3", "I-1", "I-4"]);
});

// A clone whose head moved on since the patch was written; `head` is what
// landed meanwhile in the file the patch changes on line 8.
function movedClone(head) {
  const dir = mkdtempSync(join(tmpdir(), "factory-merge-label-"));
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" });
  const file = (change) => writeFileSync(join(dir, "f.txt"), `${Array.from({ length: 20 }, (_, i) => change[i + 1] ?? String(i + 1)).join("\n")}\n`);
  git("init", "--quiet");
  file({});
  git("add", "f.txt");
  git("commit", "--quiet", "-m", "base");
  file({ 8: "eight" });
  git("commit", "--quiet", "-am", "the patch");
  const patch = git("format-patch", "-1", "--stdout");
  git("reset", "--quiet", "--hard", "HEAD~1");
  file(head);
  git("commit", "--quiet", "-am", "landed meanwhile");
  return { repo: new Repo({ cloneDir: dir }), patch };
}

async function startMerge(head, mode) {
  const { repo, patch } = movedClone(head);
  const factory = fakeFactory(async () => ({ run_id: "r1" }));
  const links = [];
  factory.dispatch = async (_def, _args, link) => (links.push(link), { run_id: "r1" });
  factory.stageCall = (_stage, issue) => ["review_merge", { id: issue.id, mode }];
  factory.store.readPatch = () => patch;
  factory.repo = repo;
  const issue = issueAt("reviewed");
  await startStage(factory, "check", issue);
  return { link: links[0], run: issue.runs[0] };
}

const MERGE_PARAMS = ["id", "title", "plan", "patch", "check_cmd", "mode", "tier", "effort", "readings"];

test("the check calls check_patch when it is served, and review_merge otherwise", () => {
  const issue = { id: "I-1", title: "t", plan: "### Goal\nDo it.", body: "", type: "change", tier: "quick", effort: "low" };
  const call = (defParams, stage = "check") => {
    const logs = [];
    const factory = {
      check: "npm test",
      defParams,
      forAgent: (text) => text,
      handoff: (_issue, def) => `/handoff/${def}.patch`,
      referencedIssues: () => "",
      withRequests: (_issue, text) => text,
      log: (line) => logs.push(line),
    };
    const [def, args] = stageCall(factory, stage, issue);
    return { def, args, logs };
  };
  const onlyNew = call({ check_patch: MERGE_PARAMS });
  assert.equal(onlyNew.def, "check_patch");
  assert.equal(onlyNew.args.patch, "/handoff/check_patch.patch");
  assert.equal(onlyNew.args.mode, "review");
  assert.deepEqual(onlyNew.logs, ["check uses check_patch"]);

  const onlyOld = call({ review_merge: MERGE_PARAMS });
  assert.equal(onlyOld.def, "review_merge");
  assert.deepEqual(onlyOld.logs, ["check uses review_merge"]);

  const both = call({ check_patch: MERGE_PARAMS, review_merge: MERGE_PARAMS, build: [] });
  assert.equal(both.def, "check_patch");
  assert.deepEqual(both.logs, ["check uses check_patch"]);

  assert.equal(call(undefined).def, "review_merge", "defs not read yet keep the def older workflows have");
  assert.equal(call({}).def, "review_merge");
  assert.equal(call({ review_merge: MERGE_PARAMS }, "merge").def, "review_merge"); // stored stage id
  assert.equal(stageKey("merge"), "check");
  assert.equal(STAGES.check.during, "merging");
});

test("a check whose replay needs no agent, three-way included, is labelled check only on its run", async () => {
  const clean = await startMerge({ 5: "five" }, "rebase");
  assert.equal(clean.link.label, CHECK_ONLY);
  assert.equal(clean.run.label, "check-only");
  assert.equal(clean.link.lane, true, "it still takes the lane and an agent slot");

  const conflict = await startMerge({ 8: "EIGHT" }, "rebase");
  assert.equal(conflict.link.label, undefined, "a conflict calls an agent");
  assert.equal(conflict.run.label, undefined);

  const unreviewed = await startMerge({ 5: "five" }, "review");
  assert.equal(unreviewed.run.label, undefined, "review mode always calls the reviewer");
});
