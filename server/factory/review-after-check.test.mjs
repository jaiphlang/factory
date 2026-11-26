// The check runs before the agent review. A failing check goes back to
// build. A passing one is reviewed on the replay, and that review's scores
// feed the gates. A later replay keeps the review when the change id
// matches. An issue already reviewed when this order switched is not
// reviewed twice.

import assert from "node:assert/strict";
import { test } from "node:test";

import { Factory } from "./index.mjs";
import { ROTATION } from "./picker.mjs";

const POLICY = { risk_threshold: 3, auto_merge: "low", auto_merge_max_lines: 200, sensitive_paths: [], max_review_fixes: 2, min_confidence: 7, min_quality: 7, rebuild_below_quality: 5 };

function factoryWith(facts = {}) {
  const store = {
    state: { policy: {}, active: [] },
    saveIssue() {},
    listIssues: () => [],
    readPatch: () => null,
    say(issue, by, kind, text) { issue.thread.push({ by, kind, text }); },
    transition(issue, to, by, note) {
      issue.history.push({ from: issue.state, to, by, note });
      issue.state = to;
    },
  };
  const factory = new Factory({ config: { policy: POLICY }, store, workers: {}, runs: {} });
  const patch = { id: "p1", change: "c1", paths: ["src/a.js"], lines: 4, insertions: 2, deletions: 2, malformed: "", ...facts };
  factory.takePatch = (issue, _run, result, stage) => {
    issue.patch = { stage, check: String(result.check ?? ""), paths: patch.paths, id: patch.id, change_id: patch.change, base_sha: result.base_sha ?? "b" };
    return { ...patch, id: patch.id, change: patch.change };
  };
  factory.replayAs = (next) => Object.assign(patch, next);
  return { factory, patch };
}

const run = { run_id: "r1" };
const issueOf = (fields = {}) => ({
  id: "I-0001", type: "change", state: "building", risk: 2, thread: [], history: [], runs: [],
  approved_patch_id: "", approved_change_id: "", review_fixes: 0, ...fields,
});
const passed = { base_sha: "b", check: "passed", conflicts: "none" };
const build = { ...passed, confidence: "9", confidence_reason: "none", confidence_note: "Covered.", assumptions: "[]" };
const review = { recommendation: "merge", verdict_reason: "Fine.", summary: "s", notes: "", highlights: "[]", quality: "9", quality_note: "Clean.", confidence_agreement: "agree" };

test("a built patch is checked before any agent review, and a failure goes back to build", () => {
  const { factory } = factoryWith();
  const issue = issueOf();
  factory.settleBuild(issue, build, run);
  assert.equal(issue.state, "reviewed");
  assert.equal(issue.review, null);
  assert.equal(issue.history.some((entry) => entry.to === "reviewing"), false);

  const failed = issueOf();
  factory.settleBuild(failed, build, run);
  failed.state = "merging";
  factory.settleMerge(failed, { ...passed, check: "failed", recommendation: "reject", summary: "The check command fails once this patch is replayed on the current commit.", notes: "1 test failed" }, run);
  assert.equal(failed.state, "ready");
  assert.match(failed.history.at(-1).note, /the check fails on this patch; sent back to build/);
  assert.equal(failed.history.some((entry) => entry.to === "built" || entry.to === "reviewing" || entry.to === "review"), false);
});

test("a passing check is reviewed on the replay, and the scores feed the gates", () => {
  const { factory } = factoryWith();
  const issue = issueOf();
  factory.settleBuild(issue, build, run);
  issue.state = "merging";
  factory.settleMerge(issue, passed, run);
  assert.equal(issue.state, "built");
  assert.equal(issue.review, null, "the check's own verdict is not the review");
  assert.match(issue.history.at(-1).note, /waiting for agent review/);
  assert.equal(issue.patch.stage, "merged");

  issue.state = "reviewing";
  factory.settleReview(issue, review, { run_id: "r2" });
  assert.equal(issue.state, "approved");
  assert.equal(issue.review.change_id, "c1");
  assert.equal(issue.review.patch_id, "p1");
  assert.match(issue.history.at(-1).note, /confidence 9 and quality 9 meet your minimum/);
});

test("an unchanged change id keeps the review, and a changed one is reviewed again", () => {
  const { factory, patch } = factoryWith();
  const kept = issueOf({
    state: "merging",
    review: { recommendation: "merge", notes: "", summary: "s", highlights: [], change_id: "c1", patch_id: "p1", run_id: "r0" },
    approved_patch_id: "p1",
    approved_change_id: "c1",
  });
  factory.replayAs({ id: "p2", change: "c1" });
  factory.settleMerge(kept, passed, run);
  assert.equal(kept.state, "approved");
  assert.match(kept.history.at(-1).note, /only surrounding code changed/);
  assert.equal(kept.review.run_id, "r0", "the stored review is the one that was kept");

  const changed = issueOf({
    state: "merging",
    review: { recommendation: "merge", notes: "", summary: "s", highlights: [], change_id: "c1", patch_id: "p1" },
    approved_patch_id: "p1",
    approved_change_id: "c1",
    review_before_check: true,
  });
  factory.replayAs({ id: "p3", change: "c2" });
  factory.settleMerge(changed, passed, run);
  assert.equal(changed.state, "built");
  assert.equal(changed.review, null);
  assert.equal(changed.review_before_check, undefined, "a different change is not the one the switch exempted");
  assert.equal(changed.approved_patch_id, "");
  assert.match(changed.history.at(-1).note, /changed while it was replayed/);
  assert.equal(patch.change, "c2");
});

test("a review stored without a change id is not matched, and goes to review as before", () => {
  const { factory } = factoryWith();
  const issue = issueOf({
    state: "merging",
    review: { recommendation: "merge", notes: "", summary: "s", highlights: [], patch_id: "p1" },
    approved_patch_id: "p1",
    approved_change_id: "",
  });
  factory.replayAs({ id: "p2", change: "c1" });
  factory.settleMerge(issue, passed, run);
  assert.equal(issue.state, "review");
  assert.match(issue.history.at(-1).note, /changed while it was replayed on a newer base/);
});

test("an issue already reviewed, or in that review, is checked once and not reviewed again", () => {
  const { factory } = factoryWith();
  const reviewed = issueOf({
    state: "reviewed",
    review: { recommendation: "merge", notes: "kept", summary: "s", highlights: [], change_id: "c1", patch_id: "p1" },
    patch: { stage: "built", id: "p1", change_id: "c1", paths: ["src/a.js"], check: "passed" },
    risk: 8,
  });
  factory.adoptLegacyReview(reviewed);
  assert.equal(reviewed.review_before_check, true);
  reviewed.state = "merging";
  factory.settleMerge(reviewed, passed, run);
  assert.equal(reviewed.state, "review", "the gates run on the stored review");
  assert.equal(reviewed.review.notes, "kept");
  assert.equal(reviewed.history.some((entry) => /waiting for agent review/.test(entry.note)), false);

  const reviewing = issueOf({
    state: "reviewing",
    patch: { stage: "built", id: "p1", change_id: "c1", paths: ["src/a.js"] },
  });
  factory.adoptLegacyReview(reviewing);
  assert.equal(reviewing.review_before_check, true);
  assert.equal(reviewing.state, "reviewing");
  factory.settleReview(reviewing, review, run);
  assert.equal(reviewing.state, "reviewed");
  assert.match(reviewing.history.at(-1).note, /this review is not repeated/);
  assert.notEqual(reviewing.state, "approved");

  const waiting = issueOf({ state: "built", patch: { stage: "built", id: "p1" } });
  factory.adoptLegacyReview(waiting);
  assert.equal(waiting.state, "reviewed");
  assert.match(waiting.history.at(-1).note, /the check runs before the agent review/);
  assert.equal(waiting.review_before_check, undefined);
});

test("a new build drops the in-flight mark, so the next check waits for an agent review", () => {
  const { factory } = factoryWith();
  // The check only replays. A clean replay's recommendation is merge, and
  // no reviewing agent wrote it. The mark must not let that land.
  factory.defParams = { review_patch: [], check_patch: [] };
  const issue = issueOf({
    state: "building",
    risk: 2,
    review_before_check: true,
    review: { recommendation: "merge", notes: "old", summary: "s", highlights: [], change_id: "c0", patch_id: "p0" },
  });
  factory.settleBuild(issue, build, run);
  assert.equal(issue.state, "reviewed");
  assert.equal(issue.review, null);
  assert.equal(issue.review_before_check, undefined);

  factory.defParams = { check_patch: [] };
  assert.equal(factory.stageCall("check", issue)[1].mode, "review", "this patch is not forced through a check that skips the reviewer");
  factory.defParams = { review_patch: [], check_patch: [] };
  assert.equal(factory.stageCall("check", issue)[1].mode, "rebase");

  issue.state = "merging";
  factory.settleMerge(issue, {
    ...passed,
    recommendation: "merge",
    verdict_reason: "Replayed on the new base without conflicts, and the check command passes.",
    summary: "Replayed on the new base without conflicts; the check command passes.",
  }, run);
  assert.equal(issue.state, "built");
  assert.equal(issue.review, null, "the check's merge recommendation is not a review");
  assert.equal(issue.approved_patch_id, "");
  assert.match(issue.history.at(-1).note, /waiting for agent review/);
  assert.equal(issue.history.some((entry) => /landing without review/.test(entry.note)), false);
});

test("the picker rotation still includes the review stage, after build and before the check", () => {
  assert.deepEqual(ROTATION, ["triage", "build", "review", "rebase", "check", "schedule"]);
});
