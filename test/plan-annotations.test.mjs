// The plan's margin notes as data: how a plan splits into blocks and how
// comments, removals and free text become the change request.

import assert from "node:assert/strict";
import { test } from "node:test";

const { annotations, planBlocks, toText } = await import("../web/views/annotate.js");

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

test("notes match a phrase by place and block text, in plan order", () => {
  const blocks = planBlocks(PLAN);
  const notes = new Map([
    ["n1", { index: 3, blockText: "change `foo.js`", start: 7, quote: "foo.js", removed: false, comment: " use bar.js " }],
    ["n2", { index: 3, blockText: "change `foo.js`", start: 0, quote: "change", removed: true, comment: "" }],
    ["n3", { index: 0, blockText: "Goal", start: 0, quote: "Goal", removed: true, comment: "" }],
    ["n4", { index: 1, blockText: "Something else", start: 0, quote: "else", removed: true, comment: "" }],
    ["n5", { index: 2, blockText: "First line second line", start: 0, quote: "line", removed: false, comment: "  " }],
  ]);
  assert.deepEqual(annotations(blocks, notes), [
    { text: "Goal", removed: true, comment: "" },
    { text: "change", removed: true, comment: "" },
    { text: "foo.js", removed: false, comment: "use bar.js" },
  ]);
});

test("toText lists removals and comments, then the free text", () => {
  const list = [
    { index: 0, text: "Goal", removed: true, comment: "" },
    { index: 3, text: "change `foo.js`", removed: true, comment: "why?\nkeep it" },
  ];
  assert.equal(toText(list, " use a queue \n"),
    '- Remove: "Goal"\n- Remove: "change `foo.js`"\n- Comment on "change `foo.js`": why?\n  keep it\n\nOther feedback:\nuse a queue');
  assert.equal(toText(list.slice(0, 1), "  "), '- Remove: "Goal"');
});

test("toText is the free text alone without notes, and empty with nothing", () => {
  assert.equal(toText([], ""), "");
  assert.equal(toText([]), "");
  assert.equal(toText([], "use a queue"), "use a queue");
});
