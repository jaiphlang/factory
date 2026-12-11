// Band counts, the three outcome kinds, the gap flag at exactly 4, and
// issues without scores (including files written before scores existed).

import assert from "node:assert/strict";
import { test } from "node:test";

import { calibrationOf, gapOf, outcomesOf, SCORE_GAP } from "./calibration.mjs";

const scored = (id, state, confidence, quality, extra = {}) => ({
  id,
  state,
  confidence: confidence == null ? extra.confidence : { score: confidence },
  quality: quality == null ? extra.quality : { score: quality },
  safety: extra.safety ?? 9,
  thread: extra.thread ?? [],
  history: extra.history ?? [],
  merge: extra.merge ?? null,
});

test("band counts land closed issues by each score and skip open or split ones", () => {
  const data = calibrationOf([
    scored("I-0001", "done", 8, 7),
    scored("I-0002", "rejected", 8, 8),
    scored("I-0003", "done", 7, 9),
    scored("I-0004", "review", 8, 8),
    scored("I-0005", "split", 8, 8),
    scored("I-0006", "reverted", 8, 6),
  ]);
  assert.deepEqual(data.confidence, [
    { score: 7, issues: 1, requested_changes: 0, merge_check_failed: 0, reverted: 0 },
    { score: 8, issues: 3, requested_changes: 0, merge_check_failed: 0, reverted: 1 },
  ]);
  assert.deepEqual(data.quality.map((band) => [band.score, band.issues, band.reverted]), [
    [6, 1, 1], [7, 1, 0], [8, 1, 0], [9, 1, 0],
  ]);
  assert.equal(data.unscored.issues, 0);
});

test("the three outcome kinds count independently on the issue's bands", () => {
  const data = calibrationOf([
    scored("I-0001", "done", 8, 8, { thread: [{ by: "human", kind: "requested changes", text: "fix the name" }] }),
    scored("I-0002", "rejected", 8, 7, { history: [{ note: "the check command fails on the new base" }] }),
    scored("I-0003", "reverted", 8, 9),
    scored("I-0004", "reverted", 7, 7, {
      thread: [{ by: "human", kind: "requested changes" }],
      history: [{ note: "needs your review: the check command failed" }],
    }),
  ]);
  const eight = data.confidence.find((band) => band.score === 8);
  assert.deepEqual([eight.issues, eight.requested_changes, eight.merge_check_failed, eight.reverted], [3, 1, 1, 1]);
  const seven = data.confidence.find((band) => band.score === 7);
  assert.deepEqual([seven.issues, seven.requested_changes, seven.merge_check_failed, seven.reverted], [1, 1, 1, 1]);
  assert.equal(outcomesOf(scored("I-0002", "rejected", 8, 7, { merge: { reasons: ["the check command did not run"] } })).merge_check_failed, true);
  assert.equal(outcomesOf(scored("I-0005", "rejected", 8, 7, { history: [{ note: "the check fails on the submitted patch" }] })).merge_check_failed, true);
});

test("a gap of 4 is flagged and 3 is not; missing scores never flag", () => {
  assert.equal(SCORE_GAP, 4);
  assert.equal(gapOf(scored("I-0001", "done", 9, 5)), 4);
  assert.equal(gapOf(scored("I-0002", "done", 8, 5)), 3);
  const data = calibrationOf([
    scored("I-0001", "done", 9, 5, { safety: 8 }),
    scored("I-0002", "rejected", 8, 5),
    scored("I-0003", "done", 10, 6, { safety: 10 }),
    scored("I-0004", "done", 5, 9),
    scored("I-0005", "review", 10, 1),
    scored("I-0006", "done", 9, null),
  ]);
  assert.deepEqual(data.flagged, [
    { id: "I-0001", confidence: 9, quality: 5, safety: 8, gap: 4 },
    { id: "I-0003", confidence: 10, quality: 6, safety: 10, gap: 4 },
  ]);
});

test("issues without scores sit apart from the bands, including old files", () => {
  const data = calibrationOf([
    { id: "I-0001", state: "done" },
    scored("I-0002", "rejected", null, null),
    { id: "I-0003", state: "done", confidence: { score: null }, quality: { score: null }, thread: [], history: [] },
    scored("I-0004", "done", 8, null),
    scored("I-0005", "done", 8, 7),
  ]);
  assert.equal(data.unscored.issues, 3, "neither score, or a missing field, is without scores");
  assert.deepEqual(data.confidence.map((band) => [band.score, band.issues]), [[8, 2]]);
  assert.deepEqual(data.quality.map((band) => [band.score, band.issues]), [[7, 1]]);
  assert.equal(data.flagged.length, 0);
});

test("an agent send-back or a build check is not a human change request or a merge-check fail", () => {
  const issue = scored("I-0001", "done", 8, 8, {
    thread: [{ by: "agent", kind: "review rejected", text: "no" }],
    history: [{ note: "patch ready: 1 file(s), +2 −0; check failed; confidence 8" }],
  });
  assert.deepEqual(outcomesOf(issue), { requested_changes: false, merge_check_failed: false, reverted: false });
  assert.deepEqual(outcomesOf(scored("I-0002", "done", 8, 8)), { requested_changes: false, merge_check_failed: false, reverted: false });
});
