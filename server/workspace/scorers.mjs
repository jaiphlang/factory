// The scorer files (.jaiph/factory/scorers/<name>/scorer.md, the Open
// Factory Spec scorer format) as the gates read them: each lists one label
// per value from 1 to 10 with its score, and a passingScore. The lowest
// label whose score reaches passingScore is the minimum that score needs to
// land without you (docs/scores.md#the-scorer-files).
//
// A file in the older format (labels that are bands such as "9-10"), or one
// that breaks a rule here, is not used: the policy value applies, as before
// the files were read, and `error` says why.

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

// Each scorer and the policy key its minimum stands in for.
export const SCORERS = [
  { name: "confidence", key: "min_confidence", what: "confidence" },
  { name: "quality", key: "min_quality", what: "quality" },
  { name: "safety", key: "min_safety", what: "safety" },
];

export const scorerPath = (name) => `.jaiph/factory/scorers/${name}/scorer.md`;

const VALUES = Array.from({ length: 10 }, (_, index) => index + 1);
const unquote = (text) => text.trim().replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1");

// The frontmatter's labels ([{value, score}]) and passingScore, as written.
// Only the keys the gate needs are read; the rest is the spec's business.
export function parseScorer(text) {
  const lines = String(text).replace(/\r\n?/g, "\n").split("\n");
  if (lines[0].trim() !== "---") throw new Error("it must open with a --- line");
  const close = lines.slice(1).findIndex((line) => line.trim() === "---");
  if (close < 0) throw new Error("its frontmatter has no closing --- line");
  const head = lines.slice(1, close + 1);
  const passing = head.map((line) => /^passingScore:\s*(.+)$/.exec(line)?.[1]).find(Boolean);
  const start = head.findIndex((line) => /^labels:\s*$/.test(line));
  const labels = [];
  if (start >= 0) {
    for (const line of head.slice(start + 1)) {
      if (!line.trim() || line.trim().startsWith("#")) continue;
      if (!/^\s/.test(line)) break;
      const item = /^\s*-\s*(.*)$/.exec(line);
      if (item) labels.push({});
      const pair = /^([\w-]+):\s*(.*)$/.exec((item ? item[1] : line).trim());
      if (pair && labels.length) labels.at(-1)[pair[1]] = unquote(pair[2]);
    }
  }
  return { labels, passingScore: passing === undefined ? undefined : unquote(passing) };
}

// Checks the labels and passingScore. Returns { labels: Map value → score,
// passingScore, minimum } or throws with the rule the file breaks.
export function checkScorer({ labels, passingScore }) {
  if (labels.some((label) => String(label.value ?? "").includes("-"))) {
    throw new Error("its labels are bands such as \"9-10\"; the factory needs one label per value from 1 to 10 (accept the workflow upgrade)");
  }
  const scores = new Map();
  for (const label of labels) {
    const value = Number(label.value);
    const score = Number(label.score);
    if (!VALUES.includes(value) || String(value) !== String(label.value).trim()) throw new Error(`label "${label.value}" is not a whole number from 1 to 10`);
    if (scores.has(value)) throw new Error(`label "${value}" appears twice`);
    if (label.score === undefined || !Number.isFinite(score) || score < 0 || score > 1) throw new Error(`label "${value}" needs a score from 0 to 1`);
    scores.set(value, score);
  }
  const missing = VALUES.filter((value) => !scores.has(value));
  if (missing.length) throw new Error(`it has no label for ${missing.join(", ")}; it needs one per value from 1 to 10`);
  for (const value of VALUES.slice(1)) {
    if (!(scores.get(value) > scores.get(value - 1))) throw new Error(`label "${value}" must score higher than label "${value - 1}"`);
  }
  const passing = Number(passingScore);
  if (passingScore === undefined || !Number.isFinite(passing) || passing < 0 || passing > 1) throw new Error("it needs a passingScore from 0 to 1");
  // The lowest label that passes; 11 when none does, so nothing lands without you.
  const minimum = VALUES.find((value) => scores.get(value) >= passing - 1e-9) ?? 11;
  return { labels: scores, passingScore: passing, minimum };
}

// A scorer read from `root` (the factory's clone), cached until the file
// changes: { name, path, labels, passingScore, minimum } or { name, path,
// error }, with error "" for a file that is fine and "missing" for none.
const cache = new Map();
export function readScorer(root, name) {
  const path = scorerPath(name);
  const file = join(root, path);
  let stamp;
  try {
    const stat = statSync(file);
    stamp = `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return { name, path, error: "missing" };
  }
  const hit = cache.get(file);
  if (hit?.stamp === stamp) return hit.result;
  let result;
  try {
    result = { name, path, error: "", ...checkScorer(parseScorer(readFileSync(file, "utf8"))) };
  } catch (error) {
    result = { name, path, error: `${path}: ${error.message}` };
  }
  cache.set(file, { stamp, result });
  return result;
}

// The text of a scorer file with its passingScore set to the score of
// label `value`, so that label is the lowest that passes; 0 passes every
// label. Throws when the file is not one the gate can use.
export function withMinimum(text, value) {
  const { labels } = checkScorer(parseScorer(text));
  const score = value === 0 ? 0 : labels.get(value);
  if (score === undefined) throw new Error(`no label ${value}`);
  if (!/^passingScore:.*$/m.test(text)) throw new Error("it has no passingScore line");
  return String(text).replace(/^passingScore:.*$/m, `passingScore: ${score}`);
}
