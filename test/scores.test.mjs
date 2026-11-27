// The builder's confidence and the reviewer's quality, end to end with the
// demo agent: they only ever add a reason to wait, ask, or build again.

import assert from "node:assert/strict";
import { test } from "node:test";

import { act, api, newIssue, setPolicy, useFactory, waitForState } from "./harness.mjs";

useFactory();

const builds = (issue) => issue.history.filter((entry) => entry.to === "building").length;

test("a low-risk patch with confidence 5 waits for a human, with the reason shown", async () => {
  const { id } = await newIssue("DEMO_CONFIDENCE_5 Record a change the builder doubts");
  const held = await waitForState(id, ["review"]);
  assert.equal(held.risk, 2);
  assert.deepEqual([held.confidence.score, held.confidence.reason, held.quality.score], [5, "implementation", 9]);
  assert.deepEqual(held.merge.reasons, ["confidence 5 is below your minimum of 7: Demo: the builder asked for a low score."]);
  assert.equal((await act(id, "reject")).status, 200);
});

test("a guess about the requirements asks right after the build, and the patch cannot be folded or delegated away", async () => {
  const { id } = await newIssue("DEMO_GUESS Record where the line goes");
  const asked = await waitForState(id, ["needs_info"]);
  assert.equal(asked.history.at(-1).from, "building", "asked before any review");
  assert.equal(asked.review, null);
  assert.match(asked.question, /confidence 4, below your minimum of 7/);
  assert.match(asked.question, /- The line goes at the end of FACTORY_DEMO\.md\./);
  assert.match(asked.question, /- Plain text, no Markdown\./);
  assert.deepEqual(asked.confidence.assumptions, ["The line goes at the end of FACTORY_DEMO.md.", "Plain text, no Markdown."]);
  const patchId = asked.patch.id;
  assert.ok(patchId, "the patch stays on the issue");

  const delegated = await api(`/api/issues/${id}/delegate`, { child: "web" });
  assert.equal(delegated.status, 409);
  assert.match(delegated.json.error, /holds the patch its build made on a guess/);

  const folded = await newIssue("Fold into the guessed issue", `DEMO_COMBINE:${id}`);
  await waitForState(folded.id, ["done"]);
  const kept = (await api(`/api/issues/${id}`)).json;
  assert.deepEqual([kept.state, kept.patch.id], ["needs_info", patchId], "triage gave the request its own issue");
  assert.doesNotMatch(kept.body, /Added by triage/);

  assert.equal((await act(id, "answer", { text: "Both guesses are right." })).status, 200);
  const done = await waitForState(id, ["done"]);
  assert.equal(done.confidence.score, 9, "the answer reached the plan, so the next build did not guess");
});

test("quality 4 goes back to build automatically, and to a human after max_review_fixes", async () => {
  const { policy } = (await api("/api/status")).json;
  const { id } = await newIssue("DEMO_QUALITY_4 Record a change the reviewer scores low");
  const held = await waitForState(id, ["review"], 120000);
  assert.equal(builds(held), 1 + policy.max_review_fixes);
  assert.equal(held.review_fixes, policy.max_review_fixes);
  assert.match(held.thread.find((entry) => entry.kind === "review rejected").text, /^Quality 4 of 10 is below 5: Demo: the reviewer asked for a low score\./);
  assert.deepEqual(held.merge.reasons, ["quality 4 is below your minimum of 7: Demo: the reviewer asked for a low score."]);
  assert.equal((await act(id, "reject")).status, 200);
});

test("a score out of range never fails the build, and the issue shows it is not scored", async () => {
  const { id } = await newIssue("DEMO_BAD_SCORE Record a change with a broken score");
  const held = await waitForState(id, ["review"]);
  assert.equal(held.patch.check, "passed");
  assert.equal(held.confidence.score, null);
  assert.match(held.history.find((entry) => entry.to === "built").note, /confidence not scored/);
  assert.deepEqual(held.merge.reasons, ["the builder's confidence is not scored: its answer had no score from 1 to 10"]);
  assert.equal((await act(id, "reject")).status, 200);
});

test("a builder's answer outside its schema is asked for again, and the build goes on", async () => {
  const { id } = await newIssue("DEMO_BAD_SCHEMA Record a change with an answer missing a field");
  const done = await waitForState(id, ["done", "review", "attention"]);
  assert.notEqual(done.state, "attention", done.error);
  assert.ok(done.patch, "the build's work is kept");
});

test("a builder's answer outside its schema twice fails the build, and the issue says why", async () => {
  const { id } = await newIssue("DEMO_BAD_SCHEMA_TWICE Record a change with an answer missing a field");
  const failed = await waitForState(id, ["attention"]);
  assert.equal(failed.failed_from, "ready");
  assert.match(failed.error, /The agent's answer did not have the shape the build asks for/);
  assert.match(failed.error, /confidence_note/);
  assert.equal(failed.patch ?? null, null, "no patch is taken from a failed run");
  assert.equal((await act(id, "reject")).status, 200);
});

test("a builder that answers failed goes to Needs attention with its reason; one that answers needs_info asks", async () => {
  const failing = await newIssue("DEMO_BUILD_FAILED Record a change the builder cannot make");
  const failed = await waitForState(failing.id, ["attention"]);
  assert.match(failed.error, /The builder could not build this: The demo asked for a failed build\./);
  assert.equal((await act(failing.id, "reject")).status, 200);

  const asking = await newIssue("DEMO_BUILD_ASK Record a change in a file the plan does not name");
  const asked = await waitForState(asking.id, ["needs_info"]);
  assert.equal(asked.history.at(-1).from, "building");
  assert.equal(asked.question, "Which file should the line go in?");
  assert.equal((await act(asking.id, "answer", { text: "FACTORY_DEMO.md" })).status, 200);
  await waitForState(asking.id, ["done"]);
});

test("an unsure reviewer leaves the patch for you in Review", async () => {
  const { id } = await newIssue("DEMO_REVIEW_UNSURE Record a change the reviewer cannot judge");
  const held = await waitForState(id, ["review"]);
  assert.equal(held.review.status, "unsure");
  assert.equal(held.review.reason, "The demo asked for an unsure review.");
  assert.equal(held.review_fixes ?? 0, 0, "unsure is not sent back to build");
  assert.deepEqual(held.merge.reasons, ["the reviewing agent says \"unsure\""]);
  assert.equal((await act(id, "reject")).status, 200);
});

test("high scores never bypass the sensitive paths or the line limit", async () => {
  const sensitive = await newIssue("DEMO_SENSITIVE Touch the manifest with high scores");
  const held = await waitForState(sensitive.id, ["review"]);
  assert.deepEqual([held.confidence.score, held.quality.score], [9, 9]);
  assert.deepEqual(held.merge.reasons.length, 1);
  assert.match(held.merge.reasons[0], /it touches package\.json/);
  await act(sensitive.id, "reject");

  assert.equal((await setPolicy({ auto_land_max_lines: 1 })).status, 200);
  try {
    // NEEDS_REPAIR: the check fails once and the repair adds a second line.
    const { id } = await newIssue("NEEDS_REPAIR Record two lines with high scores");
    const long = await waitForState(id, ["review"]);
    assert.deepEqual([long.confidence.score, long.quality.score], [9, 9]);
    assert.equal(long.confidence.note, "Demo: repaired what the check command reported.", "the repair scored the patch again");
    assert.deepEqual(long.merge.reasons, ["2 changed lines is over the limit of 1"]);
    await act(id, "reject");
  } finally {
    await setPolicy({ auto_land_max_lines: 200 });
  }
});

test("status includes a calibration table for closed scored issues", async () => {
  const { calibration } = (await api("/api/status")).json;
  assert.ok(Array.isArray(calibration.confidence));
  assert.ok(Array.isArray(calibration.quality));
  assert.equal(typeof calibration.unscored.issues, "number");
  assert.ok(Array.isArray(calibration.flagged));
});

test("min_quality and rebuild_below_quality save together, whichever way they move", async () => {
  assert.equal((await setPolicy({ min_quality: 4, rebuild_below_quality: 3 })).status, 200, "lowering both at once");
  assert.deepEqual([(await api("/api/status")).json.policy.min_quality, (await api("/api/status")).json.policy.rebuild_below_quality], [4, 3]);
  const refused = await setPolicy({ rebuild_below_quality: 5 });
  assert.equal(refused.status, 409);
  assert.match(refused.json.error, /rebuild_below_quality \(5\) must not be above policy\.min_quality \(4\)/);
  assert.equal((await setPolicy({ rebuild_below_quality: 5, min_quality: 7 })).status, 200, "raising both at once");
  const { policy } = (await api("/api/status")).json;
  assert.deepEqual([policy.min_confidence, policy.min_quality, policy.rebuild_below_quality], [7, 7, 5]);
});
