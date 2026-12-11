// How landed and rejected issues' scores turned out: a table per band for
// confidence and for quality, so the thresholds can be set from data.
// Computed from the issue files; nothing extra is stored.

import { isPerson } from "./actor.mjs";

export const SCORE_GAP = 4;
const CLOSED = new Set(["done", "rejected", "reverted"]);
// Merge-step notes only: a build's "check failed" in "patch ready: …" is not this.
const CHECK_FAIL = /the check( command)? (fails|failed|did not run)/;

export function numericScore(value) {
  const score = value?.score;
  return Number.isInteger(score) && score >= 1 && score <= 10 ? score : null;
}

export function outcomesOf(issue) {
  const requested = (issue.thread ?? []).some((entry) => isPerson(entry.by) && entry.kind === "requested changes");
  const check = (issue.history ?? []).some((entry) => CHECK_FAIL.test(entry.note ?? ""))
    || (issue.merge?.reasons ?? []).some((reason) => CHECK_FAIL.test(reason));
  return { requested_changes: requested, merge_check_failed: check, reverted: issue.state === "reverted" };
}

export function gapOf(issue) {
  const confidence = numericScore(issue.confidence);
  const quality = numericScore(issue.quality);
  return confidence !== null && quality !== null ? confidence - quality : null;
}

function empty(score) {
  return { score, issues: 0, requested_changes: 0, merge_check_failed: 0, reverted: 0 };
}

function count(band, outcomes) {
  band.issues++;
  if (outcomes.requested_changes) band.requested_changes++;
  if (outcomes.merge_check_failed) band.merge_check_failed++;
  if (outcomes.reverted) band.reverted++;
}

export function calibrationOf(issues) {
  const confidence = Array.from({ length: 10 }, (_, i) => empty(i + 1));
  const quality = Array.from({ length: 10 }, (_, i) => empty(i + 1));
  const unscored = empty(null);
  const flagged = [];
  for (const issue of issues ?? []) {
    if (!CLOSED.has(issue.state)) continue;
    const outcomes = outcomesOf(issue);
    const c = numericScore(issue.confidence);
    const q = numericScore(issue.quality);
    if (c !== null) count(confidence[c - 1], outcomes);
    if (q !== null) count(quality[q - 1], outcomes);
    if (c === null && q === null) count(unscored, outcomes);
    const gap = gapOf(issue);
    if (gap !== null && gap >= SCORE_GAP) {
      flagged.push({ id: issue.id, confidence: c, quality: q, safety: issue.safety ?? null, gap });
    }
  }
  flagged.sort((a, b) => (a.id < b.id ? -1 : 1));
  return {
    confidence: confidence.filter((band) => band.issues > 0),
    quality: quality.filter((band) => band.issues > 0),
    unscored,
    flagged,
  };
}
