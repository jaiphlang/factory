// Waiting patches are kept fresh off the lane (freshen.mjs): a patch
// that no longer replays is rebased by an agent in an ordinary slot, the
// lane only takes patches that replay cleanly, and an approval survives a
// rebase under the same rule as a replay in the lane.

import assert from "node:assert/strict";
import { test } from "node:test";

import { MAX_REBASES, needsRebase, replaysOnHead, settleRebaseRun, startRebase, waitsForRebase, releaseUnchecked } from "./freshen.mjs";
import { nextToMerge } from "./stages.mjs";

function fakeFactory({ head = "h2", clean = false } = {}) {
  const said = [];
  const transitions = [];
  const dispatched = [];
  const factory = {
    checks: 0,
    repo: {
      head: () => head,
      replaysCleanly: () => {
        factory.checks += 1;
        return clean;
      },
    },
    store: {
      readPatch: () => "From x\n",
      say: (issue, by, kind, text) => said.push(text),
      saveIssue() {},
      getIssue: (id) => factory.issues.get(id),
      transition: (issue, state, by, note) => {
        issue.state = state;
        transitions.push(note);
      },
    },
    stageCall: () => ["review_merge", { id: "I-1", patch: "/handoff/I-1.patch", check_cmd: "npm test", mode: "review" }],
    dispatch: async (def, args, meta) => {
      dispatched.push({ def, args, meta });
      return { run_id: "run-9" };
    },
    parseResult: (run) => run.result,
    takePatch: (issue, run, result) => {
      issue.patch = { ...issue.patch, base_sha: head, check: String(result.check ?? ""), id: result.id, change_id: result.change };
      return { id: result.id, change: result.change };
    },
    issues: new Map(),
    said,
    transitions,
    dispatched,
  };
  factory.waitsForRebase = (issue) => waitsForRebase(factory, issue);
  return factory;
}

const reviewed = (extra = {}) => ({ id: "I-1", state: "reviewed", priority: "medium", runs: [], patch: { base_sha: "h1", id: "p1", check: "passed" }, ...extra });

test("a reviewed patch that no longer replays on the head needs a rebase, checked once per head and patch", () => {
  const factory = fakeFactory({ clean: false });
  const issue = reviewed();
  assert.equal(needsRebase(factory, issue), true);
  assert.equal(needsRebase(factory, issue), true);
  assert.equal(factory.checks, 1, "the replay is checked once while head and patch stay the same");
  issue.patch.id = "p2";
  replaysOnHead(factory, issue);
  assert.equal(factory.checks, 2, "a new patch is checked again");
});

test("a patch that replays cleanly, is on the head, is rebasing, or failed twice does not need a rebase", () => {
  assert.equal(needsRebase(fakeFactory({ clean: true }), reviewed()), false);
  assert.equal(needsRebase(fakeFactory(), reviewed({ patch: { base_sha: "h2", id: "p1" } })), false);
  assert.equal(needsRebase(fakeFactory(), reviewed({ rebasing: "run-1" })), false);
  assert.equal(needsRebase(fakeFactory(), reviewed({ rebase_failures: 2 })), false);
  assert.equal(needsRebase(fakeFactory(), reviewed({ type: "sync" })), false);
  assert.equal(needsRebase(fakeFactory(), reviewed({ state: "review" })), false, "a patch a human is reviewing is left alone");
});

test("a rebase runs the check's def in rebase mode, off the lane and without the check", async () => {
  const factory = fakeFactory();
  const issue = reviewed();
  await startRebase(factory, issue);
  const [call] = factory.dispatched;
  assert.equal(call.def, "review_merge");
  assert.equal(call.args.mode, "rebase");
  assert.equal(call.args.check_cmd, "true", "the lane runs the check on the tree that lands");
  assert.equal(call.meta.lane, false);
  assert.equal(call.meta.stage, "rebase");
  assert.equal(call.meta.label, "rebase", "the run stores a key, not words");
  assert.equal(issue.runs.at(-1).label, "rebase");
  assert.equal(issue.rebasing, "run-9");
  assert.equal(issue.state, "reviewed", "the issue stays reviewed while it is rebased");
  assert.ok(MAX_REBASES >= 1);
});

test("the lane skips patches that need or are getting a rebase", () => {
  const factory = fakeFactory({ clean: false });
  factory.waitingFor = () => false;
  const stale = reviewed({ id: "I-1" });
  const fresh = reviewed({ id: "I-2", patch: { base_sha: "h2", id: "p9" } });
  assert.equal(nextToMerge(factory, [stale, fresh]).id, "I-2");
  assert.equal(nextToMerge(factory, [stale]), null);
  const failed = reviewed({ id: "I-3", rebase_failures: 2 });
  assert.equal(nextToMerge(factory, [failed]).id, "I-3", "after two failed rebases the lane resolves it as before");
});

function settled(factory, issue, run) {
  factory.issues.set(issue.id, issue);
  settleRebaseRun(factory, { issue: issue.id, run_id: issue.rebasing, stage: "rebase" }, run, run.status, run.result_text ?? "");
}

test("a rebased patch is stored unchecked and keeps an approval when only its context changed", () => {
  const factory = fakeFactory();
  const issue = reviewed({ rebasing: "run-9", approved_patch_id: "p1", approved_change_id: "c1" });
  settled(factory, issue, { status: "succeeded", result: { id: "p2", change: "c1", check: "passed", recommendation: "merge" } });
  assert.equal(issue.state, "reviewed", "the lane's merge runs the check before it can land");
  assert.equal(issue.patch.check, "not run");
  assert.equal(issue.approved_patch_id, "p2", "the approval follows the rebased patch");
  assert.equal(issue.rebasing, undefined);
  assert.match(factory.said.at(-1), /only surrounding code changed, so your approval stands/);
});

test("a rebase that changed the patch's own lines drops the approval and waits for the check", () => {
  const factory = fakeFactory();
  const issue = reviewed({ rebasing: "run-9", approved_patch_id: "p1", approved_change_id: "c1" });
  settled(factory, issue, { status: "succeeded", result: { id: "p2", change: "c2", check: "passed", recommendation: "merge" } });
  assert.equal(issue.state, "reviewed", "the check runs before a human sees it again");
  assert.equal(issue.patch.check, "not run");
  assert.equal(issue.approved_patch_id, "");
  assert.match(factory.said.at(-1), /your earlier approval no longer applies/);
});

test("a rebased, unchecked patch stuck in review goes back to the check's queue", () => {
  const factory = fakeFactory();
  const stuck = reviewed({ state: "review", rebased: { base: "b2" }, patch: { id: "p2", check: "not run" } });
  assert.equal(releaseUnchecked(factory, stuck), true);
  assert.equal(stuck.state, "reviewed");
  for (const left of [
    reviewed({ state: "review", patch: { id: "p2", check: "passed" }, rebased: { base: "b2" } }),
    reviewed({ state: "review", patch: { id: "p2", check: "not run" } }),
    reviewed({ patch: { id: "p2", check: "not run" }, rebased: { base: "b2" } }),
  ]) assert.equal(releaseUnchecked(factory, left), false);
});

test("an interrupted rebase is tried again; a failed one counts towards the lane fallback", () => {
  const factory = fakeFactory();
  const issue = reviewed({ rebasing: "run-9" });
  settled(factory, issue, { status: "interrupted" });
  assert.equal(issue.rebasing, undefined);
  assert.equal(issue.rebase_failures ?? 0, 0);
  issue.rebasing = "run-10";
  settled(factory, issue, { status: "failed", result_text: "agent gave up" });
  assert.equal(issue.rebase_failures, 1);
  assert.equal(issue.patch.id, "p1", "the old patch stays");
});
