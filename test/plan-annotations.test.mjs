// The plan's margin notes as data: how a plan splits into blocks and how
// comments and free text become the change request. Also the
// reserved comment column, stacking, the gold connector, and html-review
// highlight styles.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const { annotations, planBlocks, toText } = await import("../web/views/annotate.js");
const { linkPath, placeNotes } = await import("../web/views/anno-layout.js");

const PLAN = "### Goal\nShip it.\n\nFirst line\nsecond line\n- change `foo.js`\n  * nested\n\n```js\nnpm test\n```\nAfter.";

test("a plan splits into headings, paragraphs, list items and code blocks", () => {
  assert.deepEqual(planBlocks(PLAN).map(({ kind, text }) => [kind, text]), [
    ["heading", "Goal"],
    ["paragraph", "Ship it."],
    ["paragraph", "First line second line"],
    ["item", "change `foo.js`"],
    ["item", "nested"],
    ["code", "npm test"],
    ["paragraph", "After."],
  ]);
  assert.equal(planBlocks(PLAN)[3].source, "- change `foo.js`");
  assert.deepEqual(planBlocks(""), []);
});

test("a diagram is one block that keeps its mermaid fence; notes on the text around it still match", () => {
  const plan = "### Goal\nShip it.\n```mermaid\nflowchart TD\n  A --> B\n```\nThen review.";
  const blocks = planBlocks(plan);
  assert.deepEqual(blocks.map(({ kind, text }) => [kind, text]), [
    ["heading", "Goal"], ["paragraph", "Ship it."], ["code", "flowchart TD\n  A --> B"], ["paragraph", "Then review."],
  ]);
  assert.equal(blocks[2].source, "```mermaid\nflowchart TD\n  A --> B\n```");
  assert.equal(planBlocks("```js\nx\n```")[0].source, "```js\nx\n```");
  const notes = new Map([
    ["n1", { index: 1, blockText: "Ship it.", start: 0, quote: "Ship", comment: "ship what?" }],
    ["n2", { index: 3, blockText: "Then review.", start: 5, quote: "review", comment: "who reviews?" }],
  ]);
  assert.deepEqual(annotations(blocks, notes), [
    { text: "Ship", comment: "ship what?" },
    { text: "review", comment: "who reviews?" },
  ]);
});

test("notes match a phrase by place and block text, in plan order", () => {
  const blocks = planBlocks(PLAN);
  const notes = new Map([
    ["n1", { index: 3, blockText: "change `foo.js`", start: 7, quote: "foo.js", comment: " use bar.js " }],
    ["n2", { index: 3, blockText: "change `foo.js`", start: 0, quote: "change", comment: "fewer" }],
    ["n3", { index: 1, blockText: "Something else", start: 0, quote: "else", comment: "stale" }],
    ["n4", { index: 2, blockText: "First line second line", start: 0, quote: "line", comment: "  " }],
  ]);
  assert.deepEqual(annotations(blocks, notes), [
    { text: "change", comment: "fewer" },
    { text: "foo.js", comment: "use bar.js" },
  ]);
});

test("toText lists comments, then the free text", () => {
  const list = [
    { text: "Goal", comment: "why?\nkeep it" },
    { text: "change `foo.js`", comment: "rename" },
  ];
  assert.equal(toText(list, " use a queue \n"),
    '- Comment on "Goal": why?\n  keep it\n- Comment on "change `foo.js`": rename\n\nOther feedback:\nuse a queue');
  assert.equal(toText(list.slice(1), "  "), '- Comment on "change `foo.js`": rename');
});

test("toText is the free text alone without notes, and empty with nothing", () => {
  assert.equal(toText([], ""), "");
  assert.equal(toText([]), "");
  assert.equal(toText([], "use a queue"), "use a queue");
});

test("a taller note continues down; a later note stacks under it", () => {
  assert.deepEqual(placeNotes([
    { id: "a", markTop: 0, noteHeight: 100 },
    { id: "b", markTop: 40, noteHeight: 40 },
  ]).map(({ id, top }) => [id, top]), [["a", 0], ["b", 104]]);
});

test("a note lines up with its phrase when the previous note has ended", () => {
  assert.deepEqual(placeNotes([
    { id: "a", markTop: 0, noteHeight: 20 },
    { id: "b", markTop: 80, noteHeight: 20 },
  ]).map(({ id, top }) => [id, top]), [["a", 0], ["b", 80]]);
});

test("the connector is a gutter elbow from the phrase to the note", () => {
  assert.equal(linkPath({ fromX: 100, fromY: 10, toX: 120, toY: 40 }), "M100.0,10.0 H110.0 V40.0 H120.0");
});

test("the note column is 240px, comments are yellow, and nothing is struck out", () => {
  const css = readFileSync(new URL("../web/styles.css", import.meta.url), "utf8");
  assert.match(css, /\.anno-row \{[^}]*grid-template-columns: minmax\(0, 1fr\) 240px/s);
  assert.match(css, /\.anno-margin \{[^}]*\n  height: 0;/s);
  assert.doesNotMatch(css, /:has\(\.anno-note\)[^{]*240px/);
  assert.doesNotMatch(css, /#ffe566/);
  assert.match(css, /\.anno-mark\.comment \{[^}]*background: #fff7cc/s);
  assert.match(css, /\.anno-mark\.comment \{[^}]*border-bottom: 2px solid #d69e2e/s);
  assert.match(css, /\.anno-mark\.comment \{[^}]*color: #1c2128/s);
  assert.match(css, /\.anno-note \{[^}]*background: #fffbeb/s);
  assert.match(css, /\.anno-note \{[^}]*color: #713f12/s);
  assert.match(css, /\.anno-note \{[^}]*border-left: 4px solid #d69e2e/s);
  assert.match(css, /\.anno-links \{[^}]*color: #d69e2e/s);
  assert.doesNotMatch(css, /\.anno-links \{[^}]*stroke-dasharray/s);
  assert.doesNotMatch(css, /anno-mark\.removed/);
  assert.match(css, /\.anno-row\[data-kind="item"\]:not\(:has\(\+ \.anno-row\[data-kind="item"\]\)\)/);
});
