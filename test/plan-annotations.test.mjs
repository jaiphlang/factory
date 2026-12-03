// The plan's margin notes as data: how a plan splits into blocks and how
// comments and free text become the change request. Also the floated
// comment box and the html-review highlight styles.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const { annotations, planBlocks, toText } = await import("../web/views/annotate.js");
const { autoGrow, lineBox } = await import("../web/views/anno-lines.js");
const { delayedDelete } = await import("../web/views/anno-delete.js");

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

test("a comment box floats right with a max-width and padding, comments are yellow, and nothing is struck out", () => {
  const css = readFileSync(new URL("../web/styles.css", import.meta.url), "utf8");
  assert.match(css, /\.anno-note \{[^}]*float: right/s);
  assert.match(css, /\.anno-note \{[^}]*max-width: 33%/s);
  assert.match(css, /\.anno-note \{[^}]*min-width: 200px/s);
  assert.match(css, /\.anno-note \{[^}]*padding: var\(--space-8\)/s);
  assert.match(css, /@media \(max-width: 900px\) \{\s*\.anno-note \{\s*float: none;\s*max-width: none/);
  assert.doesNotMatch(css, /anno-row|anno-margin|anno-links/);
  assert.doesNotMatch(css, /#ffe566/);
  assert.match(css, /\.anno-mark\.comment \{[^}]*background: var\(--uchu-yellow-2\)/s);
  assert.match(css, /\.anno-mark\.comment \{[^}]*border-bottom: 2px solid var\(--uchu-yellow-7\)/s);
  assert.match(css, /\.anno-mark\.comment \{[^}]*color: var\(--uchu-yin-9\)/s);
  assert.match(css, /\.anno-note \{[^}]*background: var\(--uchu-yellow-1\)/s);
  assert.match(css, /\.anno-note \{[^}]*color: var\(--uchu-yin-9\)/s);
  assert.match(css, /\.anno-note \{[^}]*border-left: 4px solid var\(--uchu-yellow-7\)/s);
  assert.doesNotMatch(css, /anno-mark\.removed/);
  assert.match(css, /\.anno-block\[data-kind="item"\]:not\(:has\(\+ \.anno-block\[data-kind="item"\]\)\)/);
});

test("a delayed delete counts down, can be cancelled, and fires after 5 s", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const ticks = [];
  let done = 0;
  const cancel = delayedDelete(5, (left) => ticks.push(left), () => done++);
  t.mock.timers.tick(2000);
  cancel();
  t.mock.timers.tick(10000);
  assert.deepEqual(ticks, [4, 3]);
  assert.equal(done, 0);
  delayedDelete(5, (left) => ticks.push(left), () => done++);
  t.mock.timers.tick(5000);
  assert.equal(done, 1);
});

test("the note editor is yellow, outlined and without grey input chrome; lines are gold and hidden when narrow", () => {
  const css = readFileSync(new URL("../web/styles.css", import.meta.url), "utf8");
  assert.match(css, /\.anno-note textarea \{[^}]*background: var\(--uchu-yellow-1\)/s);
  assert.match(css, /\.anno-note textarea \{[^}]*color: inherit/s);
  assert.match(css, /\.anno-note textarea \{[^}]*font: inherit/s);
  assert.match(css, /\.anno-note textarea \{[^}]*border: 0/s);
  assert.match(css, /\.anno-note textarea \{[^}]*resize: none/s);
  assert.match(css, /\.anno-note\.editing \{[^}]*outline: 2px solid var\(--blue\)/s);
  assert.match(css, /\.annotated \{[^}]*position: relative/s);
  assert.match(css, /\.anno-lines \{[^}]*pointer-events: none/s);
  assert.match(css, /\.anno-line \{[^}]*border-top: 1px solid var\(--uchu-yellow-7\)/s);
  assert.match(css, /@media \(max-width: 900px\) \{[^@]*\.anno-lines \{\s*display: none/);
});

test("the note editor grows to its text", () => {
  const input = { style: { height: "" }, scrollHeight: 96 };
  autoGrow(input);
  assert.equal(input.style.height, "96px");
  input.scrollHeight = 140;
  autoGrow(input);
  assert.equal(input.style.height, "140px");
});

test("a connector runs from the phrase end to the note", () => {
  assert.deepEqual(lineBox({ x: 10, y: 20 }, { x: 40, y: 20 }), { left: 10, top: 20, width: 30, angle: 0 });
  const slanted = lineBox({ x: 0, y: 0 }, { x: 3, y: 4 });
  assert.equal(slanted.width, 5);
  assert.ok(slanted.angle > 50 && slanted.angle < 54);
});
