// A sync conflict freezes merging and landing, names the issue that holds
// them, and is the work the picker starts first.

import assert from "node:assert/strict";
import { test } from "node:test";

import { activityEvents } from "../http/control.mjs";
import { idleReason } from "./idle.mjs";
import { pickNext } from "./picker.mjs";
import { noteWaitReasons } from "./waiting.mjs";
import { waitsForRebase } from "./freshen.mjs";
import { conflictHoldText, laneHeld, laneHoldStatus, noteConflictApproval, openConflictIssue } from "./conflicts.mjs";

const TEXT = "Merging and landing wait for I-0297, which resolves a conflict between your main and the factory's commits.";
const APPROVE = "Approve I-0297 to unblock merging";

function holdFactory(issues) {
  const state = { active: [] };
  return {
    baseBranch: "main",
    paused: false,
    missingDefs: new Set(),
    missingDefNote: () => "",
    config: { maxConcurrent: 4 },
    log() {},
    repo: { needsSync: () => true, head: () => "head", replaysCleanly: () => false },
    syncProblem: () => "conflict",
    workers: {},
    store: {
      state,
      listIssues: () => issues,
      getIssue: (id) => issues.find((issue) => issue.id === id) ?? null,
      readPatch: () => "diff --git a/x b/x",
      saveIssue() {},
      saveState() {},
      say() {},
      createIssue(fields) {
        const issue = { id: "I-0297", history: [], ...fields };
        issues.push(issue);
        return issue;
      },
      dispatches: () => [],
    },
    budget: () => ({ exhausted: false }),
    usage: () => ({ state: "open" }),
    laneBusy: () => false,
  };
}

test("the lane stays held until the sync resolution is approved", () => {
  const conflict = { id: "I-0297", type: "sync", state: "review", history: [] };
  const factory = holdFactory([conflict, { id: "I-1", state: "reviewed" }]);
  assert.equal(laneHeld(factory), true);
  conflict.state = "approved";
  assert.equal(laneHeld(factory), false);
  assert.equal(laneHoldStatus(factory), null);
  conflict.state = "review";
  factory.syncProblem = () => "";
  assert.equal(laneHeld(factory), false);
});

test("a pending sync conflict names the issue on the idle reason and on held patches, including a rebase", () => {
  const conflict = { id: "I-0297", type: "sync", state: "ready", history: [] };
  const reviewed = { id: "I-1", state: "reviewed", patch: { id: "p1", base_sha: "old" } };
  const approved = { id: "I-2", state: "approved" };
  const rebasing = { id: "I-3", state: "reviewed", rebasing: "run-1", patch: { id: "p3", base_sha: "old" } };
  const stale = { id: "I-4", state: "reviewed", patch: { id: "p4", base_sha: "old" } };
  const queued = { id: "I-5", state: "queued" };
  const issues = [conflict, reviewed, approved, rebasing, stale, queued];
  const factory = holdFactory(issues);
  assert.equal(waitsForRebase(factory, rebasing), true);
  assert.equal(waitsForRebase(factory, stale), true);
  noteWaitReasons(factory, issues);
  for (const issue of [reviewed, approved, rebasing, stale]) {
    assert.equal(issue.waiting, TEXT);
    assert.equal(issue.wait_kind, "blocked");
  }
  assert.equal(queued.waiting, undefined);
  assert.equal(conflict.waiting, undefined);
  assert.equal(idleReason(factory).text, TEXT);
  assert.equal(conflictHoldText(factory, conflict), TEXT);
  assert.deepEqual(laneHoldStatus(factory), { text: TEXT, stations: ["check", "land"] });

  factory.repo = { needsSync: () => false, head: () => "head", replaysCleanly: () => false };
  factory.syncProblem = () => "";
  noteWaitReasons(factory, issues);
  for (const issue of [reviewed, approved, rebasing, stale, queued]) assert.equal(issue.waiting, undefined);
  assert.equal(idleReason(factory), null);
  assert.equal(laneHoldStatus(factory), null);
});

test("a conflict issue is created at high priority and the real picker starts it before a build of equal or higher priority", () => {
  const factory = holdFactory([]);
  const issue = openConflictIssue(factory, { ours: "a".repeat(40), upstream: "b".repeat(40), files: ["server/factory/topics.mjs"] });
  assert.equal(issue.priority, "high");
  assert.equal(issue.type, "sync");
  const limits = { slots: 1, builds: Infinity, lane: false, rebases: 2 };
  const highBuild = { stage: "build", priority: "high", issue: { id: "I-1", type: "change" } };
  const sync = { stage: "build", priority: issue.priority, issue };
  const first = pickNext([highBuild, sync], [], 3, limits);
  assert.equal(first.item.issue.id, "I-0297");
  assert.equal(first.pointer, 3, "the exception does not spend another stage's turn");
  const low = { stage: "review", priority: "low", issue: { id: issue.id, type: "sync" } };
  const highTriage = { stage: "triage", priority: "high", issue: { id: "I-2", type: "change" } };
  assert.equal(pickNext([highTriage, low], [], 0, limits).item.issue.id, "I-0297");
  assert.equal(pickNext([highTriage, highBuild], [], 0, limits).item.issue.id, "I-2", "with no conflict waiting the priority rule stands");
  const capped = { slots: 2, builds: 1, lane: false, rebases: 2 };
  assert.equal(pickNext([highTriage, sync], [{ stage: "build" }], 0, capped).item.issue.id, "I-2", "a conflict that cannot start does not hold the slot");
});

test("Activity says to approve the resolution once, and drops it when the issue lands", () => {
  const issue = { id: "I-0297", type: "sync", state: "review", title: "Resolve the conflict", history: [] };
  const factory = holdFactory([issue]);
  let saves = 0;
  factory.store.saveState = () => { saves += 1; };
  noteConflictApproval(factory);
  noteConflictApproval(factory);
  assert.equal(saves, 1);
  assert.equal(factory.store.state.conflict_approval.text, APPROVE);
  const said = () => activityEvents({ store: factory.store }).filter((event) => event.text === APPROVE);
  assert.equal(said().length, 1);
  const other = holdFactory([{ id: "I-1", type: "change", state: "review", title: "A patch", history: [] }]);
  noteConflictApproval(other);
  assert.equal(other.store.state.conflict_approval, undefined);
  issue.state = "done";
  noteConflictApproval(factory);
  assert.equal(factory.store.state.conflict_approval, undefined);
  assert.equal(said().length, 0);
  assert.equal(saves, 2);
});
