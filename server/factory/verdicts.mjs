// What the builder's confidence and the reviewer's verdict decide about who
// acts next: the requester (needs_info, right after a build that guessed
// what was wanted), the builder again (a rejected or low-quality patch), or
// triage (a plan the reviewer says is wrong). Whether a patch may merge
// without a human is in gates.mjs.

import { belowRebuild, confidenceFrom, firstLine, guessedRequirements, qualityFrom } from "../core/scores.mjs";

// Called for every build result. A new patch has not been reviewed: its
// quality starts unknown.
export function scoreBuild(factory, issue, result) {
  issue.confidence = confidenceFrom(result);
  issue.quality = null;
}

// A review that scored the patch replaces the quality; one that did not
// (older workflows, or the merge step keeping the agent review) leaves it.
export function scoreReview(factory, issue, result) {
  const quality = qualityFrom(result);
  if (quality) issue.quality = quality;
}

// The builder had to guess about the requirements and is below the minimum
// confidence: ask the requester before a review is spent on the guess. The
// patch stays on the issue (see holdsPatch in intake.mjs). Returns true
// when it asked.
export function askAfterBuild(factory, issue) {
  if (issue.type === "flows" || !guessedRequirements(factory.policy, issue.confidence)) return false;
  const { score, assumptions, note } = issue.confidence;
  const min = factory.policy.min_confidence;
  const guesses = assumptions.length ? assumptions : [firstLine(note) || "The builder did not list them."];
  issue.question = [
    `The builder had to guess what you want (confidence ${score}, below your minimum of ${min}). Is each guess right? Where it is not, say what you want instead.`,
    guesses.map((guess) => `- ${guess}`).join("\n"),
    note,
    "Your answer goes to triage with the request, and the next build starts from its plan.",
  ].filter(Boolean).join("\n\n");
  issue.form = null;
  factory.store.say(issue, "agent", "question", issue.question);
  factory.store.transition(issue, "needs_info", "agent", `the builder guessed about the requirements: confidence ${score} is below your minimum of ${min}`);
  return true;
}

// A reviewer that rejects the patch or scores it below rebuild_below_quality
// sends it back to its builder with the notes; one that says the plan itself
// is wrong ("replan") sends the issue back to triage. Either takes one of
// max_review_fixes rounds; after that the issue waits for a human. Returns
// true when it sent the issue back. A submitted patch is never rebuilt
// without you: it waits for you with the reviewer's notes.
export function sendBack(factory, issue) {
  const fixes = issue.review_fixes ?? 0;
  const { max_review_fixes: limit, rebuild_below_quality: rebuild } = factory.policy;
  const { recommendation, notes, summary } = issue.review;
  const replan = recommendation === "replan" && !["patch", "sync"].includes(issue.type);
  const lowQuality = belowRebuild(factory.policy, issue.quality);
  if (["flows", "patch"].includes(issue.type) || fixes >= limit || !(replan || lowQuality || recommendation === "reject")) return false;
  const quality = lowQuality ? `Quality ${issue.quality.score} of 10 is below ${rebuild}: ${issue.quality.note || "the reviewer gave no note."}` : "";
  const text = [quality, notes.trim() || summary].filter(Boolean).join("\n\n");
  issue.review_fixes = fixes + 1;
  issue.fresh = false;
  issue.approved_patch_id = "";
  issue.approved_change_id = "";
  const round = `round ${issue.review_fixes} of ${limit}`;
  if (replan) {
    factory.store.say(issue, "agent", "replan", text);
    factory.store.transition(issue, "queued", "agent", `reviewer says the plan is wrong; sent back to triage (${round})`);
    return true;
  }
  issue.feedback = text;
  factory.store.say(issue, "agent", "review rejected", text);
  const why = recommendation === "reject" ? "reviewer rejected" : `quality ${issue.quality.score} is below ${rebuild}`;
  factory.store.transition(issue, "ready", "agent", `${why}; sent back to build (${round})`);
  return true;
}
