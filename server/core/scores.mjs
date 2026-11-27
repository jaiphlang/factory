// The builder's confidence and the reviewer's quality, read from a run's
// result, and the reasons they give a patch to wait for a human.
//
// A result without the field comes from workflows that do not score: the
// issue keeps null and the other gates decide alone. A result with the field
// but no whole number from 1 to 10 in it is "not scored" (score null), which
// waits for a human. A score only ever adds a reason to wait.

const REASONS = ["requirements", "implementation", "none"];
const MAX_ASSUMPTIONS = 10;
// Any open assumption about the requirements caps the confidence here.
export const REQUIREMENTS_CAP = 5;

const oneLine = (text, limit) => {
  const value = String(text ?? "").replace(/\s+/g, " ").trim();
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value;
};

// 1-10, or null for anything else ("", "high", 7.5, 0, 11).
export function scoreOf(value) {
  const text = String(value ?? "").trim();
  if (!/^\d+$/.test(text)) return null;
  const score = Number(text);
  return score >= 1 && score <= 10 ? score : null;
}

// The builder's assumptions: an array of {text} records (the build's
// returns schema), as short strings.
function listOf(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map((item) => oneLine(typeof item?.text === "string" ? item.text : "", 300)).filter(Boolean).slice(0, MAX_ASSUMPTIONS);
}

// { score, reason, note, assumptions } from a build result's
// confidence_score, confidence_reason, confidence_note and assumptions, or
// null when the workflows do not score.
export function confidenceFrom(result) {
  if (!result || !("confidence_score" in result)) return null;
  let score = scoreOf(result.confidence_score);
  const reason = String(result.confidence_reason ?? "").trim().toLowerCase();
  const assumptions = listOf(result.assumptions);
  const known = REASONS.includes(reason) ? reason : "";
  if (score !== null && known === "requirements" && assumptions.length) score = Math.min(score, REQUIREMENTS_CAP);
  return { score, reason: known, note: String(result.confidence_note ?? "").trim().slice(0, 2000), assumptions };
}

// { score, note, agreement } from a review result's quality_score,
// quality_note and confidence_agreement, or null when the review does not
// score. agreement: "agree" or "disagree" with the builder's confidence, or "".
export function qualityFrom(result) {
  if (!result || !("quality_score" in result)) return null;
  const agreement = String(result.confidence_agreement ?? "").trim().toLowerCase();
  return {
    score: scoreOf(result.quality_score),
    note: String(result.quality_note ?? "").trim().slice(0, 2000),
    agreement: ["agree", "disagree"].includes(agreement) ? agreement : "",
  };
}

export const firstLine = (note) => oneLine(String(note ?? "").trim().split("\n")[0], 200);
const withNote = (text, note) => (firstLine(note) ? `${text}: ${firstLine(note)}` : text);

// The plain-words reasons the scores hold a patch, [] when they do not.
export function scoreReasons(policy, issue) {
  const reasons = [];
  const confidence = issue.confidence;
  if (confidence && confidence.score === null) reasons.push("the builder's confidence is not scored: its answer had no score from 1 to 10");
  else if (confidence && confidence.score < policy.min_confidence) {
    reasons.push(withNote(`confidence ${confidence.score} is below your minimum of ${policy.min_confidence}`, confidence.note));
  }
  const quality = issue.quality;
  if (quality && quality.score === null) reasons.push("the reviewer's quality is not scored: its answer had no score from 1 to 10");
  else if (quality && quality.score < policy.min_quality) {
    reasons.push(withNote(`quality ${quality.score} is below your minimum of ${policy.min_quality}`, quality.note));
  }
  return reasons;
}

// Whether the builder guessed about what was wanted and is not sure enough:
// the issue then asks the requester before anyone reviews the patch.
export function guessedRequirements(policy, confidence) {
  return Boolean(confidence) && confidence.reason === "requirements" && confidence.score !== null && confidence.score < policy.min_confidence;
}

// Whether the reviewer scored the patch low enough to build it again.
export function belowRebuild(policy, quality) {
  return Boolean(quality) && quality.score !== null && quality.score < policy.rebuild_below_quality;
}
