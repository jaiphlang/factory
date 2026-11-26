// What the scores and the reviewer decide, through the real settle methods
// of the Factory: build, agent review and merge results in, states out.

import assert from "node:assert/strict";
import { test } from "node:test";

import { Factory } from "./index.mjs";

const POLICY = { risk_threshold: 3, auto_land: "low", auto_land_max_lines: 200, sensitive_paths: [], max_review_fixes: 2, min_confidence: 7, min_quality: 7, rebuild_below_quality: 5 };

function factoryWith(facts = {}) {
  const store = {
    state: { policy: {}, active: [] },
    saveIssue() {},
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
const OLD_BUILD = { base_sha: "b", check: "passed" };
const OLD_REVIEW = { recommendation: "merge", verdict_reason: "Fine.", summary: "s", notes: "", highlights: "[]" };
const build = (fields = {}) => ({ ...OLD_BUILD, confidence: "9", confidence_reason: "none", confidence_note: "Covered by tests.", assumptions: "[]", ...fields });
const review = (fields = {}) => ({ ...OLD_REVIEW, quality: "9", quality_note: "Clean.", confidence_agreement: "agree", ...fields });

// Build, agent review and a clean check, stopping where the issue leaves the line.
function drive(factory, issue, buildResult, reviewResult) {
  factory.settleBuild(issue, buildResult, run);
  if (issue.state !== "reviewed") return issue;
  issue.state = "merging";
  factory.settleMerge(issue, { ...OLD_BUILD, conflicts: "none", recommendation: "merge" }, run);
  if (issue.state !== "built") return issue;
  issue.state = "reviewing";
  factory.settleReview(issue, reviewResult, run);
  return issue;
}

test("workflows that return no score fields merge by the old rules", () => {
  const issue = drive(factoryWith(), newIssue(), OLD_BUILD, OLD_REVIEW);
  assert.equal(issue.state, "approved");
  assert.deepEqual(issue.merge, { auto: true, reasons: [] });
  assert.equal(issue.confidence, null);
  assert.equal(issue.quality, null);
});

test("high scores merge, and the history says the scores met the minimum", () => {
  const issue = drive(factoryWith(), newIssue(), build(), review());
  assert.equal(issue.state, "approved");
  assert.match(issue.history.at(-1).note, /confidence 9 and quality 9 meet your minimum/);
});

test("a low-risk patch with confidence 5 waits for a human with the reason", () => {
  const issue = drive(factoryWith(), newIssue(), build({ confidence: "5", confidence_reason: "implementation", confidence_note: "The retry path is untested." }), review());
  assert.equal(issue.state, "review");
  assert.deepEqual(issue.merge.reasons, ["confidence 5 is below your minimum of 7: The retry path is untested."]);
});

test("a guess about the requirements asks the requester right after the build, keeping the patch", () => {
  const issue = drive(factoryWith(), newIssue(), build({ confidence: "6", confidence_reason: "requirements", confidence_note: "The plan names no module.", assumptions: JSON.stringify(["It belongs in the parser."]) }), review());
  assert.equal(issue.state, "needs_info");
  assert.equal(issue.confidence.score, 5, "an open requirements assumption caps it at 5");
  assert.match(issue.question, /confidence 5, below your minimum of 7/);
  assert.match(issue.question, /- It belongs in the parser\./);
  assert.equal(issue.thread.at(-1).kind, "question");
  assert.equal(issue.patch.stage, "built", "the patch stays on the issue");
  assert.equal(issue.review, null, "no review was spent on the guess");
});

test("a workflow edit that guessed is not asked about: it always waits for a human", () => {
  const issue = { ...newIssue(), type: "flows" };
  const factory = factoryWith({ paths: [".jaiph/factory/flows/triage.jh"] });
  factory.settleBuild(issue, build({ confidence: "3", confidence_reason: "requirements", assumptions: "[\"x\"]" }), run);
  assert.equal(issue.state, "reviewed");
  assert.equal(issue.confidence.score, 3);
});

test("a malformed score never fails the build: it is not scored, and the patch waits", () => {
  const issue = drive(factoryWith(), newIssue(), build({ confidence: "", confidence_reason: "", confidence_note: "", assumptions: "[]" }), review({ quality: "" }));
  assert.equal(issue.state, "review");
  assert.match(issue.history.find((entry) => entry.to === "reviewed").note, /confidence not scored/);
  assert.equal(issue.merge.reasons.length, 2);
  for (const reason of issue.merge.reasons) assert.match(reason, /not scored/);
});

test("quality 4 goes back to build with the notes, and to a human after max_review_fixes", () => {
  const factory = factoryWith();
  const issue = newIssue();
  for (let round = 1; round <= POLICY.max_review_fixes; round += 1) {
    drive(factory, issue, build(), review({ quality: "4", quality_note: "No test for the new branch." }));
    assert.equal(issue.state, "ready", `round ${round}`);
    assert.match(issue.feedback, /^Quality 4 of 10 is below 5: No test for the new branch\./);
    assert.match(issue.history.at(-1).note, new RegExp(`quality 4 is below 5; sent back to build \\(round ${round} of 2\\)`));
    issue.state = "building";
  }
  drive(factory, issue, build(), review({ quality: "4", quality_note: "No test for the new branch." }));
  assert.equal(issue.state, "review");
  assert.deepEqual(issue.merge.reasons, ["quality 4 is below your minimum of 7: No test for the new branch."]);
});

test("quality between the rebuild line and the minimum waits for a human without a rebuild", () => {
  const issue = drive(factoryWith(), newIssue(), build(), review({ quality: "6", quality_note: "Docs not updated." }));
  assert.equal(issue.state, "review");
  assert.equal(issue.review_fixes, 0);
  assert.deepEqual(issue.merge.reasons, ["quality 6 is below your minimum of 7: Docs not updated."]);
});

test("one blocking defect still rejects the patch, whatever the quality", () => {
  const issue = drive(factoryWith(), newIssue(), build(), review({ recommendation: "reject", notes: "Breaks the API.", quality: "9" }));
  assert.equal(issue.state, "ready");
  assert.equal(issue.feedback, "Breaks the API.");
});

test("high scores never bypass the line limit or the sensitive paths", () => {
  const long = drive(factoryWith({ lines: 900 }), newIssue(), build({ confidence: "10" }), review({ quality: "10" }));
  assert.equal(long.state, "review");
  assert.deepEqual(long.merge.reasons, ["900 changed lines is over the limit of 200"]);
  const sensitive = drive(factoryWith({ paths: ["package.json"] }), newIssue(), build({ confidence: "10" }), review({ quality: "10" }));
  assert.equal(sensitive.state, "review");
  assert.match(sensitive.merge.reasons.join(";"), /it touches package\.json/);
});

test("a reviewer that says the plan is wrong sends the issue to triage, then to a human", () => {
  const factory = factoryWith();
  const issue = newIssue();
  for (let round = 1; round <= POLICY.max_review_fixes; round += 1) {
    drive(factory, issue, build(), review({ recommendation: "replan", notes: "The plan edits the wrong module." }));
    assert.equal(issue.state, "queued", `round ${round}`);
    assert.deepEqual(issue.thread.at(-1), { by: "agent", kind: "replan", text: "The plan edits the wrong module." });
    assert.match(issue.history.at(-1).note, /plan is wrong; sent back to triage/);
    assert.match(factory.triageContext(issue), /Reviewer \(replan\): The plan edits the wrong module\./);
    issue.state = "building";
  }
  drive(factory, issue, build(), review({ recommendation: "replan", notes: "Still wrong." }));
  assert.equal(issue.state, "review");
  assert.match(issue.merge.reasons.join(";"), /plan itself is wrong/);
});
