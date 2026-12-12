import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { checkScorer, parseScorer, readScorer, scorerPath, withMinimum } from "./scorers.mjs";

const shipped = (name) => readFileSync(new URL(`../../scorers/${name}/scorer.md`, import.meta.url), "utf8");
const dirs = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function scorer(labels, passing = "0.7") {
  return ["---", "name: Test", "labels:", ...labels.flatMap(([value, score]) => [`  - value: "${value}"`, `    score: ${score}`]), `passingScore: ${passing}`, "---", "The rubric.", ""].join("\n");
}
const ten = (scoreOf = (value) => value / 10) => Array.from({ length: 10 }, (_, index) => [10 - index, scoreOf(10 - index)]);

test("each shipped scorer has one label per value from 1 to 10, and its minimum is the lowest passing label", () => {
  for (const [name, minimum] of [["confidence", 7], ["quality", 7], ["safety", 8]]) {
    const read = checkScorer(parseScorer(shipped(name)));
    assert.deepEqual([...read.labels.keys()].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], name);
    assert.equal(read.minimum, minimum, name);
    // Every label has its own line in the rubric the agent reads.
    const body = shipped(name).split(/\n---\n/).at(-1);
    for (let value = 1; value <= 10; value += 1) assert.match(body, new RegExp(`^${value}: `, "m"), `${name} ${value}`);
  }
});

test("the minimum follows passingScore and the label scores, not the numbers", () => {
  assert.equal(checkScorer(parseScorer(scorer(ten(), "0.65"))).minimum, 7);
  assert.equal(checkScorer(parseScorer(scorer(ten(), "0"))).minimum, 1);
  assert.equal(checkScorer(parseScorer(scorer(ten(), "1"))).minimum, 10);
  // Uneven scores: 8 scores 0.95, so passing at 0.9 needs only 8.
  assert.equal(checkScorer(parseScorer(scorer(ten((value) => (value === 8 ? 0.95 : value === 9 ? 0.96 : value === 10 ? 1 : value / 10)), "0.9"))).minimum, 8);
});

test("a scorer the gate cannot use says why", () => {
  const broken = [
    [scorer([["9-10", 0.9], ["7-8", 0.7], ["5-6", 0.5], ["3-4", 0.3], ["1-2", 0.1]]), /bands such as "9-10"/],
    [scorer(ten().filter(([value]) => value !== 4)), /no label for 4/],
    [scorer(ten((value) => (value === 6 ? 0.4 : value / 10))), /label "6" must score higher than label "5"/],
    [scorer([...ten(), [7, 0.7]]), /label "7" appears twice/],
    [scorer(ten(), "1.5"), /passingScore from 0 to 1/],
    [scorer([...ten().slice(1), ["ten", 1]]), /label "ten" is not a whole number/],
    ["no frontmatter", /must open with a --- line/],
  ];
  for (const [text, message] of broken) assert.throws(() => checkScorer(parseScorer(text)), message);
});

test("withMinimum sets passingScore to that label's score and keeps the rest of the file", () => {
  const text = shipped("quality");
  const lower = withMinimum(text, 5);
  assert.match(lower, /^passingScore: 0\.5$/m);
  assert.equal(lower.replace(/^passingScore:.*$/m, ""), text.replace(/^passingScore:.*$/m, ""));
  assert.equal(checkScorer(parseScorer(lower)).minimum, 5);
  assert.match(withMinimum(text, 0), /^passingScore: 0$/m);
  assert.throws(() => withMinimum(scorer([["9-10", 0.9]]), 7), /bands/);
});

test("readScorer reads the clone's file, reports a missing one, and rereads a changed one", () => {
  const root = mkdtempSync(join(tmpdir(), "scorers-"));
  dirs.push(root);
  assert.equal(readScorer(root, "quality").error, "missing");
  const file = join(root, scorerPath("quality"));
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, scorer(ten(), "0.7"));
  assert.equal(readScorer(root, "quality").minimum, 7);
  writeFileSync(file, scorer(ten(), "0.4") + "\n");
  utimesSync(file, new Date(), new Date(Date.now() + 5000));
  assert.equal(readScorer(root, "quality").minimum, 4);
  writeFileSync(file, scorer([["9-10", 0.9]]));
  utimesSync(file, new Date(), new Date(Date.now() + 10000));
  assert.match(readScorer(root, "quality").error, /^\.jaiph\/factory\/scorers\/quality\/scorer\.md: its labels are bands/);
});
