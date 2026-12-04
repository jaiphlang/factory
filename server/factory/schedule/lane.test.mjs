// A sync that stopped (unresolved, or failed) while your branch still has
// commits the clone lacks holds merging and landing, and says so on the
// idle reason, the approved patches it holds and the Floor.

import assert from "node:assert/strict";
import { test } from "node:test";

import { idleReason } from "../idle.mjs";
import { noteWaitReasons } from "../waiting.mjs";
import { laneHeld, laneHoldStatus, syncHoldText } from "./lane.mjs";
import { updateInPlace } from "../../core/recipe.mjs";

const TEXT = "Merging and landing wait: taking your main stopped on a conflict the agent could not resolve. Retry the sync, with a note for the agent if it helps.";

function holdFactory(issues) {
  const state = { active: [], sync: { ok: false, status: "unresolved", error: "F2 conflicts in a.txt", upstream: "u" } };
  return {
    baseBranch: "main",
    paused: false,
    missingDefs: new Set(),
    missingDefNote: () => "",
    config: { maxConcurrent: 4 },
    log() {},
    repo: { needsSync: () => true, head: () => "head", replaysCleanly: () => false },
    syncProblem: () => state.sync?.error ?? "",
    workers: {},
    store: {
      state,
      listIssues: () => issues,
      getIssue: (id) => issues.find((issue) => issue.id === id) ?? null,
      readPatch: () => "diff --git a/x b/x",
      saveIssue() {},
      update(ref, recipe, options) { const target = updateInPlace((id) => this.getIssue?.(id), ref, recipe, options); this.saveIssue?.(target); return target; },
      draft(ref) { return typeof ref === "string" ? this.getIssue?.(ref) : ref; },
      saveState() {},
      say() {},
      dispatches: () => [],
    },
    budget: () => ({ exhausted: false }),
    usage: () => ({ state: "open" }),
    laneBusy: () => false,
  };
}

test("the lane is held while a stopped sync leaves your commits out, and only then", () => {
  const factory = holdFactory([{ id: "I-1", state: "approved" }]);
  assert.equal(laneHeld(factory), true);
  factory.repo.needsSync = () => false;
  assert.equal(laneHeld(factory), false, "you merged by hand, or the sync went through");
  factory.repo.needsSync = () => true;
  factory.store.state.sync = { ok: true, status: "rebased" };
  assert.equal(laneHeld(factory), false);
  assert.equal(laneHoldStatus(factory), null);
});

test("a stopped sync is the idle reason and the note on the approved patches it holds", async () => {
  const approved = { id: "I-2", state: "approved", patch: { id: "p2", base_sha: "old" } };
  const stale = { id: "I-4", state: "approved", patch: { id: "p4", base_sha: "old" } };
  const queued = { id: "I-5", state: "queued" };
  const issues = [approved, stale, queued];
  const factory = holdFactory(issues);
  await noteWaitReasons(factory, issues);
  for (const issue of [approved, stale]) {
    assert.equal(issue.waiting, TEXT);
    assert.equal(issue.wait_kind, "lane", "held by your branch, not by another issue");
  }
  assert.equal(queued.waiting, undefined);
  assert.equal(idleReason(factory).text, TEXT);
  assert.equal(syncHoldText(factory), TEXT);
  assert.deepEqual(laneHoldStatus(factory), { text: TEXT, stations: ["integrate"] });
  factory.store.state.sync = { ok: false, status: "failed", error: "git fetch failed" };
  assert.match(syncHoldText(factory), /taking your main failed/);

  factory.repo = { needsSync: () => false, head: () => "head", replaysCleanly: () => false };
  await noteWaitReasons(factory, issues);
  for (const issue of [approved, stale, queued]) assert.equal(issue.waiting, undefined);
  assert.equal(idleReason(factory), null);
  assert.equal(laneHoldStatus(factory), null);
});
