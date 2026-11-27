// Reading the builder's confidence and the reviewer's quality from a result,
// and the reasons they give a patch to wait.

import assert from "node:assert/strict";
import { test } from "node:test";

import { belowRebuild, confidenceFrom, guessedRequirements, qualityFrom, scoreOf, scoreReasons } from "./scores.mjs";

const policy = { min_confidence: 7, min_quality: 7, rebuild_below_quality: 5 };

test("a score is a whole number from 1 to 10, as a number or a string", () => {
  assert.deepEqual([1, "7", " 10 ", 10].map(scoreOf), [1, 7, 10, 10]);
  assert.deepEqual(["", "high", 7.5, "7.5", 0, 11, "-3", null, undefined, true, "8/10"].map(scoreOf), Array(11).fill(null));
});

test("a result without the field is not scored by the workflows; one with a bad value is not scored", () => {
  assert.equal(confidenceFrom({ status: "built", check: "passed" }), null, "workflows that do not score: the other gates decide alone");
  assert.equal(qualityFrom({ status: "approve" }), null);
  assert.deepEqual(confidenceFrom({ confidence_score: 0, confidence_reason: "none", confidence_note: "", assumptions: [] }), { score: null, reason: "none", note: "", assumptions: [] });
  assert.equal(qualityFrom({ quality_score: 11 }).score, null);
  assert.equal(qualityFrom({ quality_score: 7.5 }).score, null);
});

test("confidence keeps its reason, note and assumptions, and requirements assumptions cap it at 5", () => {
  const read = confidenceFrom({ confidence_score: 6, confidence_reason: "implementation", confidence_note: "Retry path untested.", assumptions: [] });
  assert.deepEqual(read, { score: 6, reason: "implementation", note: "Retry path untested.", assumptions: [] });
  const guessed = confidenceFrom({ confidence_score: 9, confidence_reason: "requirements", confidence_note: "n", assumptions: [{ text: "the parser" }, { text: "" }, { text: 3 }, { text: "  plain   text  " }] });
  assert.equal(guessed.score, 5);
  assert.deepEqual(guessed.assumptions, ["the parser", "plain text"]);
  assert.equal(confidenceFrom({ confidence_score: 9, confidence_reason: "requirements", assumptions: [] }).score, 9, "no open assumption, no cap");
  assert.deepEqual(confidenceFrom({ confidence_score: 8, assumptions: "one\ntwo" }).assumptions, [], "assumptions are an array of {text} records");
  assert.equal(confidenceFrom({ confidence_score: 8, confidence_reason: "vibes" }).reason, "");
});

test("quality keeps its note and whether the reviewer agrees with the builder", () => {
  assert.deepEqual(qualityFrom({ quality_score: 8, quality_note: "Fine.", confidence_agreement: "disagree" }), { score: 8, note: "Fine.", agreement: "disagree" });
  assert.equal(qualityFrom({ quality_score: 8, confidence_agreement: "maybe" }).agreement, "");
});

test("scores below their minimum, or not scored, each give one reason in plain words", () => {
  assert.deepEqual(scoreReasons(policy, {}), [], "workflows that do not score add nothing");
  assert.deepEqual(scoreReasons(policy, { confidence: { score: 7, note: "" }, quality: { score: 7, note: "" } }), [], "at the minimum passes");
  assert.deepEqual(scoreReasons(policy, {
    confidence: { score: 5, note: "Two paths untested.\nMore detail." },
    quality: { score: 6, note: "No test for the empty case." },
  }), [
    "confidence 5 is below your minimum of 7: Two paths untested.",
    "quality 6 is below your minimum of 7: No test for the empty case.",
  ]);
  const unscored = scoreReasons(policy, { confidence: { score: null, note: "" }, quality: { score: null, note: "" } });
  assert.equal(unscored.length, 2);
  for (const reason of unscored) assert.match(reason, /not scored/);
});

test("only a requirements doubt below the minimum asks; only quality below the rebuild line rebuilds", () => {
  assert.equal(guessedRequirements(policy, { score: 4, reason: "requirements" }), true);
  assert.equal(guessedRequirements(policy, { score: 4, reason: "implementation" }), false);
  assert.equal(guessedRequirements(policy, { score: 7, reason: "requirements" }), false);
  assert.equal(guessedRequirements(policy, { score: null, reason: "requirements" }), false, "not scored waits for a human instead");
  assert.equal(guessedRequirements(policy, null), false);
  assert.equal(belowRebuild(policy, { score: 4 }), true);
  assert.equal(belowRebuild(policy, { score: 5 }), false);
  assert.equal(belowRebuild(policy, { score: null }), false);
  assert.equal(belowRebuild(policy, null), false);
});
