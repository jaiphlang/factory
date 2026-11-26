// The files the reviewing agent marks as key: sanitized when a review
// settles, shown first in the diff view, and never part of the merge decision.

import assert from "node:assert/strict";
import { test } from "node:test";

class FakeNode {}
class Text extends FakeNode {
  constructor(text) { super(); this.text = text; }
  get textContent() { return this.text; }
}
class Element extends FakeNode {
  constructor(tag) { super(); this.tag = tag; this.children = []; this.attrs = {}; this.className = ""; }
  get textContent() { return this.children.map((child) => child.textContent).join(""); }
  set textContent(text) { this.children = [new Text(text)]; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  setAttribute(key, value) { this.attrs[key] = String(value); }
  addEventListener() {}
  all(test) { return this.children.flatMap((child) => (child instanceof Element ? [...(test(child) ? [child] : []), ...child.all(test)] : [])); }
}
globalThis.Node = FakeNode;
globalThis.document = { createElement: (tag) => new Element(tag), createTextNode: (text) => new Text(text) };

const { diffView } = await import("../web/lib/format.js");
const { mergeDecision } = await import("../server/factory/gates.mjs");
const { reviewHighlights } = await import("../server/factory/settle.mjs");
const { settleMerge } = await import("../server/factory/check-settle.mjs");
const { scoreReview, sendBack } = await import("../server/factory/verdicts.mjs");
// The topics settleMerge calls as methods of the factory.
const wire = (factory) => Object.assign(factory, {
  mergeDecision: (issue, seen) => mergeDecision(factory, issue, seen),
  scoreReview: (issue, result) => scoreReview(factory, issue, result),
  sendBack: (issue) => sendBack(factory, issue),
});

const patch = (...paths) => paths.map((path) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-a\n+b\n`).join("");
const byClass = (name) => (node) => node.className === name;
const fileOrder = (node) => node.all(byClass("diff-file")).map((file) => file.children[0].textContent);
const headings = (node) => node.all((child) => child.tag === "h3").map((child) => child.textContent);

test("highlighted files come first with their notes, the rest under Other changes", () => {
  const view = diffView(patch("a.js", "b.js", "c.js", "d.js"), {
    highlights: [{ path: "c.js", note: "the new rule" }, { path: "gone.js", note: "not in the patch" }, { path: "a.js", note: "its caller" }],
  });
  assert.deepEqual(headings(view), ["Key changes", "Other changes"]);
  const [key, other] = view.all(byClass("diff-group"));
  assert.deepEqual(fileOrder(key), ["c.js", "a.js"]);
  assert.deepEqual(fileOrder(other), ["b.js", "d.js"]);
  assert.deepEqual(key.all(byClass("diff-note")).map((note) => note.textContent), ["the new rule", "its caller"]);
  assert.equal(other.all(byClass("diff-note")).length, 0);
  assert.doesNotMatch(view.textContent, /not in the patch/);
});

test("without highlights, or with none that match, the diff renders as before", () => {
  for (const highlights of [undefined, [], [{ path: "gone.js", note: "x" }], "nonsense", [null, { note: "no path" }]]) {
    const view = diffView(patch("a.js", "b.js"), { highlights });
    assert.deepEqual(headings(view), []);
    assert.equal(view.all(byClass("diff-group")).length, 0);
    assert.deepEqual(fileOrder(view), ["a.js", "b.js"]);
  }
});

test("when every file is highlighted there is no Other changes group", () => {
  const view = diffView(patch("a.js"), { highlights: [{ path: "a.js", note: "" }] });
  assert.deepEqual(headings(view), ["Key changes"]);
  assert.equal(view.all(byClass("diff-note")).length, 0);
});

test("review highlights are sanitized: only patch paths, no duplicates, at most 5", () => {
  const paths = ["a.js", "b.js", "c.js", "d.js", "e.js", "f.js", "g.js"];
  const raw = JSON.stringify([
    { path: "a.js", note: "first" }, { path: "a.js", note: "again" }, { path: "x.js", note: "elsewhere" },
    { path: 3, note: "bad" }, { path: "b.js", note: 7 }, null, "c.js", { path: "b.js" },
    { path: "c.js", note: "line\nbreak" }, { path: "d.js", note: "z".repeat(500) }, { path: "e.js", note: "e" }, { path: "f.js", note: "f" },
  ]);
  const out = reviewHighlights(raw, paths);
  assert.deepEqual(out.map((item) => item.path), ["a.js", "b.js", "c.js", "d.js", "e.js"]);
  assert.deepEqual([out[0].note, out[1].note, out[2].note], ["first", "", "line break"]);
  assert.equal(out[3].note.length, 300);
  for (const bad of [undefined, "", "not json", "{}", JSON.stringify({ path: "a.js" }), 42]) assert.deepEqual(reviewHighlights(bad, paths), []);
  assert.deepEqual(reviewHighlights([{ path: "a.js", note: "array" }], paths), [{ path: "a.js", note: "array" }]);
});

test("settling a review stores the highlights and leaves the merge decision alone", () => {
  const settle = (highlights) => {
    const facts = { id: "p1", paths: ["a.js", "b.js"], lines: 4, insertions: 2, deletions: 2 };
    const moves = [];
    const factory = {
      policy: { risk_threshold: 3, auto_merge: "low", auto_merge_max_lines: 200, sensitive_paths: [], max_review_fixes: 2 },
      takePatch: (issue) => { issue.patch = { check: "passed" }; return facts; },
      refusesPaths: () => false,
      store: { transition: (_issue, state) => moves.push(state) },
    };
    wire(factory);
    const issue = { id: "I-1", type: "change", risk: 2, approved_patch_id: "" };
    settleMerge(factory, issue, { recommendation: "merge", verdict_reason: "  Small and checked.  ", summary: "s", notes: "", check: "passed", highlights }, { run_id: "r1" });
    return { issue, moves };
  };
  const plain = settle(undefined);
  const marked = settle(JSON.stringify([{ path: "b.js", note: "why" }, { path: "nope.js", note: "no" }]));
  assert.equal(plain.issue.review.verdict_reason, "Small and checked.");
  assert.deepEqual(plain.issue.review.highlights, []);
  assert.deepEqual(marked.issue.review.highlights, [{ path: "b.js", note: "why" }]);
  assert.deepEqual(marked.issue.merge, plain.issue.merge);
  assert.deepEqual(marked.moves, plain.moves);
  assert.equal(marked.issue.merge.auto, true);
});

test("a review result without verdict_reason stores an empty reason", () => {
  const facts = { id: "p1", paths: ["a.js"], lines: 2, insertions: 1, deletions: 1 };
  const factory = {
    policy: { risk_threshold: 3, auto_merge: "off", auto_merge_max_lines: 200, sensitive_paths: [], max_review_fixes: 2 },
    takePatch: (issue) => { issue.patch = { check: "passed" }; return facts; },
    refusesPaths: () => false,
    store: { transition() {} },
  };
  wire(factory);
  const issue = { id: "I-1", type: "change", risk: 2, approved_patch_id: "" };
  settleMerge(factory, issue, { recommendation: "unsure", summary: "s", notes: "", check: "passed" }, { run_id: "r1" });
  assert.equal(issue.review.verdict_reason, "");
});

const longPatch = (path, hunks) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n` + hunks.map(({ at, context, changes }) =>
  `@@ -${at},${context + changes} +${at},${context + changes} @@\n${Array.from({ length: context }, (_, i) => ` c${i}\n`).join("")}${Array.from({ length: changes }, (_, i) => `+n${i}\n`).join("")}`).join("");
const diffRows = (view) => view.all((node) => ["add", "del", "hunk", ""].includes(node.className) && node.tag === "div" && node.children.length > 0 && node.className !== "diff-body" && node.className !== "diff-file");
const buttons = (view, label) => view.all((node) => node.tag === "button" && node.textContent === label);

test("a long key-change diff shows the busiest hunk, capped, with a count and expand button", () => {
  const text = longPatch("a.js", [{ at: 1, context: 3, changes: 2 }, { at: 50, context: 10, changes: 30 }]);
  const view = diffView(text, { highlights: [{ path: "a.js", note: "n" }] });
  const rows = diffRows(view);
  assert.equal(rows.length, 20);
  assert.match(rows[0].textContent, /^@@ -50,/);
  assert.match(view.textContent, /Showing 20 of 48 diff lines/);
  const [button] = buttons(view, "Show whole diff");
  assert.ok(button);
  button.onclick?.({ preventDefault() {} });
});

test("a short key-change diff, and files outside Key changes, show whole with no button", () => {
  const short = diffView(longPatch("a.js", [{ at: 1, context: 3, changes: 10 }]), { highlights: [{ path: "a.js", note: "n" }] });
  assert.equal(diffRows(short).length, 15);
  assert.equal(buttons(short, "Show whole diff").length, 0);
  const plain = diffView(longPatch("a.js", [{ at: 1, context: 5, changes: 40 }]));
  assert.equal(diffRows(plain).length, 47);
  assert.equal(buttons(plain, "Show whole diff").length, 0);
});
