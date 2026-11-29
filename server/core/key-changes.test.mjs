// Cited excerpts: a range is kept only inside one changed hunk, a bad list
// is no list, and replaying a patch does not move the line numbers.

import assert from "node:assert/strict";
import { test } from "node:test";

import { MAX_RANGE_LINES, MAX_TOTAL_LINES, checkCited, keyChangesFrom, limitKeyChanges, readCited, recheckKeyChanges, takeKeyChanges } from "./key-changes.mjs";

const file = (path, lines) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,19 +1,19 @@\n${lines}\n`;
const body = (name) => `${Array.from({ length: 9 }, (_, i) => ` ${name}-L${i + 1}`).join("\n")}\n-${name}-old\n+${name}-CORE\n${Array.from({ length: 9 }, (_, i) => ` ${name}-L${i + 11}`).join("\n")}`;
const patch = file("a.js", body("a"));

test("a range inside one hunk is kept and one outside it is dropped", () => {
  const out = keyChangesFrom(JSON.stringify([
    { path: "a.js", start: 10, end: 10, note: "the core" },
    { path: "a.js", start: 100, end: 110, note: "past the hunk" },
    { path: "missing.js", start: 1, end: 2, note: "no such file" },
  ]), patch);
  assert.deepEqual(out.kept, [{ path: "a.js", start: 10, end: 10, note: "the core" }]);
  assert.equal(out.dropped, 2);
  assert.equal(out.cited.length, 3);
});

test("a range that spans two hunks is dropped", () => {
  const text = `diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1,3 +1,3 @@\n a\n-b\n+c\n@@ -20,3 +20,3 @@\n d\n-e\n+f\n`;
  const out = checkCited([
    { path: "a.js", start: 1, end: 22, note: "both" },
    { path: "a.js", start: 2, end: 2, note: "one" },
  ], text);
  assert.deepEqual(out.kept.map((item) => item.note), ["one"]);
  assert.equal(out.dropped, 1);
});

test("a deleted file is cited on the old side", () => {
  const text = "diff --git a/gone.js b/gone.js\ndeleted file mode 100644\n--- a/gone.js\n+++ /dev/null\n@@ -10,4 +0,0 @@\n-line10\n-line11\n-line12\n-line13\n";
  const out = checkCited([
    { path: "gone.js", start: 11, end: 12, note: "removed" },
    { path: "gone.js", start: 1, end: 2, note: "never there" },
  ], text);
  assert.deepEqual(out.kept.map((item) => item.note), ["removed"]);
  assert.equal(out.dropped, 1);
});

test("the list is capped at 8, duplicates collapse, and a bad list is null", () => {
  const items = Array.from({ length: 9 }, (_, i) => ({ path: "a.js", start: i + 1, end: i + 1, note: "n" }));
  assert.equal(readCited(items).length, 8);
  assert.equal(readCited([{ path: "a.js", start: 1, end: 1, note: "a" }, { path: "a.js", start: 1, end: 1, note: "again" }]).length, 1);
  assert.deepEqual(readCited("[]"), []);
  for (const bad of [undefined, "", "not json", "{}", { path: "a.js" }, 42, [{ path: 3 }], [{ path: "a.js", start: 0, end: 1 }]]) {
    assert.equal(readCited(bad), null);
  }
  assert.equal(readCited([{ nope: true }, { path: "a.js" }]), null, "a non-empty list with no usable item is malformed");
});

test("rechecking a replaced patch drops ranges that no longer sit in a hunk and does not remap them", () => {
  const kept = checkCited([{ path: "a.js", start: 10, end: 10, note: "core" }], patch);
  // The replacement hunk starts at line 40, so line 10 is no longer inside it.
  const later = "diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -40,3 +40,3 @@\n a\n-b\n+c\n";
  const again = recheckKeyChanges(kept, later);
  assert.equal(again.kept.length, 0);
  assert.equal(again.dropped, 1);
  assert.equal(again.cited[0].start, 10);
});

test("a build clears a missing list, a review keeps it or an empty one, and a new patch rechecks it", () => {
  const current = checkCited([{ path: "a.js", start: 10, end: 10, note: "core" }], patch);
  assert.equal(takeKeyChanges(current, { check: "passed" }, patch, "build"), null);
  assert.deepEqual(takeKeyChanges(current, { status: "built", key_changes: [] }, patch, "build").cited, [], "a build that cites nothing clears the list");
  assert.equal(takeKeyChanges(current, { status: "approve" }, patch, "review"), current);
  assert.equal(takeKeyChanges(current, { status: "approve", key_changes: [] }, patch, "review"), current, "[] keeps the builder's list");
  assert.equal(takeKeyChanges(current, { key_changes: "nope" }, patch, "review"), current);
  const replacement = takeKeyChanges(current, { key_changes: [{ path: "a.js", start: 11, end: 12, note: "wider" }] }, patch, "review");
  assert.deepEqual(replacement.kept.map((item) => item.note), ["wider"]);
  const later = "diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -40,3 +40,3 @@\n a\n-b\n+c\n";
  const replayed = takeKeyChanges(current, { check: "passed" }, later, "patch");
  assert.equal(replayed.kept.length, 0);
  assert.equal(replayed.cited[0].start, 10);
});

// A new file: one hunk over every line, so any range inside it is "in the patch".
const newFile = (path, count) => `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${count} @@\n${Array.from({ length: count }, (_, i) => `+${path}-${i + 1}`).join("\n")}\n`;

test("a range longer than the limit is dropped, even a whole new file", () => {
  const text = newFile("big.test.mjs", 206);
  const out = keyChangesFrom([
    { path: "big.test.mjs", start: 1, end: 206, note: "the whole file" },
    { path: "big.test.mjs", start: 50, end: 50 + MAX_RANGE_LINES - 1, note: "at the limit" },
  ], text);
  assert.deepEqual(out.kept.map((item) => item.note), ["at the limit"]);
  assert.equal(out.dropped, 1);
});

test("excerpts stop at the total line limit, most important first", () => {
  const text = newFile("a.js", 400);
  const items = Array.from({ length: 6 }, (_, i) => ({ path: "a.js", start: 1 + i * 50, end: 30 + i * 50, note: `item ${i + 1}` }));
  const out = keyChangesFrom(items, text);
  assert.equal(out.kept.reduce((sum, item) => sum + item.end - item.start + 1, 0) <= MAX_TOTAL_LINES, true);
  assert.deepEqual(out.kept.map((item) => item.note), ["item 1", "item 2", "item 3", "item 4"]);
  assert.equal(out.dropped, 2);
});

test("a list stored before the limits is cut to them when shown", () => {
  const stored = { cited: [], kept: [{ path: "t.mjs", start: 1, end: 206, note: "whole" }, { path: "a.mjs", start: 40, end: 65, note: "core" }], dropped: 1 };
  assert.deepEqual(limitKeyChanges(stored), { cited: [], kept: [{ path: "a.mjs", start: 40, end: 65, note: "core" }], dropped: 2 });
  const fine = { cited: [], kept: [{ path: "a.mjs", start: 1, end: 10, note: "" }], dropped: 0 };
  assert.equal(limitKeyChanges(fine), fine);
  assert.equal(limitKeyChanges(null), null);
});
