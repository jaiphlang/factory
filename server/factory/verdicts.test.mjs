// What the scores and the reviewer decide, through the real settle methods
// of the Factory: build, agent review and merge results in, states out.

import assert from "node:assert/strict";
import { test } from "node:test";

import { Factory } from "./index.mjs";
import { updateInPlace } from "../core/recipe.mjs";

const POLICY = { risk_threshold: 3, auto_land: "low", auto_land_max_lines: 200, sensitive_paths: [], max_review_fixes: 2, min_confidence: 7, min_quality: 7, rebuild_below_quality: 5 };

function factoryWith(facts = {}) {
  const store = {
    state: { policy: {}, active: [] },
    saveIssue() {},
    update(ref, recipe, options) { const target = updateInPlace((id) => this.getIssue?.(id), ref, recipe, options); this.saveIssue?.(target); return target; },
    draft(ref) { return typeof ref === "string" ? this.getIssue?.(ref) : ref; },
    listIssues: () => [],
    say(issue, by, kind, text) { issue.thread.push({ by, kind, text }); },
    transition(issue, to, by, note) {
      issue.history.push({ from: issue.state, to, by, note });
      issue.state = to;
    },
  };
  const factory = new Factory({ config: { policy: POLICY }, store, workers: {}, runs: {} });
  const patch = { id: "p1", paths: ["src/a.js"], lines: 4, insertions: 2, deletions: 2, malformed: "", ...facts };
  factory.takePatch = (issue, run, result, stage) => {
    issue.patch = { stage, check: String(result.check ?? ""), paths: patch.paths, id: patch.id, base_sha: "b", insertions: patch.lines, deletions: 0 };
    return patch;
  };
  return factory;
}

const newIssue = () => ({ id: "I-0001", type: "change", state: "building", risk: 2, thread: [], history: [], approved_patch_id: "", review_fixes: 0 });
const run = { run_id: "r1" };
// Results from workflows that do not score, then the shipped ones that do.
const PLAIN_BUILD = { status: "built", base_sha: "b", check: "passed" };
const PLAIN_REVIEW = { status: "approve", reason: "Fine.", summary: "s", notes: "" };
const build = (fields = {}) => ({ ...PLAIN_BUILD, reason: "", question: "", confidence_score: 9, confidence_reason: "none", confidence_note: "Covered by tests.", assumptions: [], key_changes: [], ...fields });
const review = (fields = {}) => ({ ...PLAIN_REVIEW, quality_score: 9, quality_note: "Clean.", confidence_agreement: "agree", key_changes: [], ...fields });

// Build, then the agent review, stopping where the issue leaves the line.
async function drive(factory, issue, buildResult, reviewResult) {
  await factory.settleBuild(issue, buildResult, run);
  if (issue.state !== "built") return issue;
  issue.state = "reviewing";
  await factory.settleReview(issue, reviewResult, run);
  return issue;
}

test("workflows that return no score fields merge by the other gates", async () => {
  const issue = await drive(factoryWith(), newIssue(), PLAIN_BUILD, PLAIN_REVIEW);
  assert.equal(issue.state, "approved");
  assert.deepEqual(issue.merge, { auto: true, reasons: [] });
  assert.equal(issue.confidence, null);
  assert.equal(issue.quality, null);
});

test("high scores merge, and the history says the scores met the minimum", async () => {
  const issue = await drive(factoryWith(), newIssue(), build(), review());
  assert.equal(issue.state, "approved");
  assert.match(issue.history.at(-1).note, /confidence 9 and quality 9 meet your minimum/);
});

test("a low-risk patch with confidence 5 waits for a human with the reason", async () => {
  const issue = await drive(factoryWith(), newIssue(), build({ confidence_score: 5, confidence_reason: "implementation", confidence_note: "The retry path is untested." }), review());
  assert.equal(issue.state, "review");
  assert.deepEqual(issue.merge.reasons, ["confidence 5 is below your minimum of 7: The retry path is untested."]);
});

test("a guess about the requirements asks the requester right after the build, keeping the patch", async () => {
  const issue = await drive(factoryWith(), newIssue(), build({ confidence_score: 6, confidence_reason: "requirements", confidence_note: "The plan names no module.", assumptions: [{ text: "It belongs in the parser." }] }), review());
  assert.equal(issue.state, "needs_info");
  assert.equal(issue.confidence.score, 5, "an open requirements assumption caps it at 5");
  assert.match(issue.question, /confidence 5, below your minimum of 7/);
  assert.match(issue.question, /- It belongs in the parser\./);
  assert.equal(issue.thread.at(-1).kind, "question");
  assert.equal(issue.patch.stage, "built", "the patch stays on the issue");
  assert.equal(issue.review, null, "no review was spent on the guess");
});

test("a workflow edit that guessed is not asked about: it always waits for a human", async () => {
  const issue = { ...newIssue(), type: "flows" };
  const factory = factoryWith({ paths: [".jaiph/factory/flows/triage.jh"] });
  await factory.settleBuild(issue, build({ confidence_score: 3, confidence_reason: "requirements", assumptions: [{ text: "x" }] }), run);
  assert.equal(issue.state, "built");
  assert.equal(issue.confidence.score, 3);
});

test("a score out of range never fails the build: it is not scored, and the patch waits", async () => {
  const issue = await drive(factoryWith(), newIssue(), build({ confidence_score: 0, confidence_note: "" }), review({ quality_score: 11 }));
  assert.equal(issue.state, "review");
  assert.match(issue.history.find((entry) => entry.to === "built").note, /confidence not scored/);
  assert.equal(issue.merge.reasons.length, 2);
  for (const reason of issue.merge.reasons) assert.match(reason, /not scored/);
});

test("quality 4 goes back to build with the notes, and to a human after max_review_fixes", async () => {
  const factory = factoryWith();
  const issue = newIssue();
  for (let round = 1; round <= POLICY.max_review_fixes; round += 1) {
    await drive(factory, issue, build(), review({ quality_score: 4, quality_note: "No test for the new branch." }));
    assert.equal(issue.state, "ready", `round ${round}`);
    assert.match(issue.feedback, /^Quality 4 of 10 is below 5: No test for the new branch\./);
    assert.match(issue.history.at(-1).note, new RegExp(`quality 4 is below 5; sent back to build \\(round ${round} of 2\\)`));
    issue.state = "building";
  }
  await drive(factory, issue, build(), review({ quality_score: 4, quality_note: "No test for the new branch." }));
  assert.equal(issue.state, "review");
  assert.deepEqual(issue.merge.reasons, ["quality 4 is below your minimum of 7: No test for the new branch."]);
});

test("quality between the rebuild line and the minimum waits for a human without a rebuild", async () => {
  const issue = await drive(factoryWith(), newIssue(), build(), review({ quality_score: 6, quality_note: "Docs not updated." }));
  assert.equal(issue.state, "review");
  assert.equal(issue.review_fixes, 0);
  assert.deepEqual(issue.merge.reasons, ["quality 6 is below your minimum of 7: Docs not updated."]);
});

test("one blocking defect still rejects the patch, whatever the quality", async () => {
  const issue = await drive(factoryWith(), newIssue(), build(), review({ status: "reject", notes: "Breaks the API.", quality_score: 9 }));
  assert.equal(issue.state, "ready");
  assert.equal(issue.feedback, "Breaks the API.");
});

test("high scores never bypass the line limit or the sensitive paths", async () => {
  const long = await drive(factoryWith({ lines: 900 }), newIssue(), build({ confidence_score: 10 }), review({ quality_score: 10 }));
  assert.equal(long.state, "review");
  assert.deepEqual(long.merge.reasons, ["900 changed lines is over the limit of 200"]);
  const sensitive = await drive(factoryWith({ paths: ["package.json"] }), newIssue(), build({ confidence_score: 10 }), review({ quality_score: 10 }));
  assert.equal(sensitive.state, "review");
  assert.match(sensitive.merge.reasons.join(";"), /it touches package\.json/);
});

test("an unsure reviewer leaves the patch for a person in Review, whatever the scores", async () => {
  const issue = await drive(factoryWith(), newIssue(), build(), review({ status: "unsure", notes: "Cannot tell whether the plan is right." }));
  assert.equal(issue.state, "review");
  assert.equal(issue.review_fixes, 0, "unsure is not sent back to build");
  assert.deepEqual(issue.merge.reasons, ["the reviewing agent says \"unsure\""]);
});

test("a builder that needs an answer asks it, and one that failed goes to Needs attention with its reason", async () => {
  const asked = await drive(factoryWith(), newIssue(), build({ status: "needs_info", question: "Which module?" }), review());
  assert.equal(asked.state, "needs_info");
  assert.equal(asked.question, "Which module?");
  assert.deepEqual(asked.thread.at(-1), { by: "agent", kind: "question", text: "Which module?" });
  assert.equal(asked.patch, undefined, "no patch is taken");
  const factory = factoryWith();
  factory.needsAttention = (issue, from, message) => Object.assign(issue, { state: "attention", failed_from: from, error: message });
  const failed = await drive(factory, newIssue(), build({ status: "failed", reason: "The plan asks for an API this repository does not have." }), review());
  assert.equal(failed.state, "attention");
  assert.equal(failed.failed_from, "ready");
  assert.match(failed.error, /could not build this: The plan asks for an API this repository does not have\./);
});

test("a result without a valid status is a failed run with a clear message", async () => {
  await assert.rejects(async () => factoryWith().settleBuild(newIssue(), { base_sha: "b", check: "passed" }, run), /The build returned no status; it must be one of built, needs_info, failed/);
  const issue = await drive(factoryWith(), newIssue(), build(), review());
  issue.state = "reviewing";
  await assert.rejects(async () => factoryWith().settleReview(issue, { recommendation: "merge" }, run), /The agent review returned no status; it must be one of approve, reject, unsure/);
  await assert.rejects(async () => factoryWith().settleReview(issue, { status: "merge" }, run), /returned the status "merge"/);
});
