// Small text helpers shared by every layer.

export function megabytes(bytes) {
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

export function clip(text, limit) {
  const value = String(text ?? "");
  return value.length > limit ? `${value.slice(0, limit)}\n… (truncated)` : value;
}

// Whether a failed run's text says an agent hit a usage limit. settle.mjs
// puts the issue back in line and marks the provider out of quota on it,
// so a false match idles a provider that has quota. A run's text can carry
// test output, and a test may be named after a usage limit ("a prompt that
// failed on a usage limit …"), so the lines a test runner prints for a test
// are not read.

const USAGE_LIMIT = /usage limit|session limit|rate.?limit|limit reached|hit your [a-z ]*limit|out of (extra )?usage|quota exceeded|credit balance is too low/i;
// TAP (ok / not ok / # Subtest:), node's spec reporter (✔ ✖) and jaiph test (▸ ✓ ✗).
const TEST_LINE = /^\s*(?:(?:not )?ok \d+\b|# Subtest:|[✔✖▸✓✗] )/;

export function hitUsageLimit(text) {
  return String(text ?? "").split("\n").some((line) => !TEST_LINE.test(line) && USAGE_LIMIT.test(line));
}

// Board chip and reviewer label when Build skipped the affected tests
// (selector skip or missing). Never reads as a pass.
export const NOT_RUN_LABEL = "Tests run in Integrate";

// What the agent review reads as `tests`: the human label (and selector
// reason) for not_run; passed / failed / empty stay as they were.
export function reviewTestsLabel(check, reason = "") {
  if (check === "not_run") {
    const detail = String(reason ?? "").trim();
    return detail ? `${NOT_RUN_LABEL}: ${detail}` : NOT_RUN_LABEL;
  }
  return check || "not run";
}
