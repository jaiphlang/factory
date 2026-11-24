// The risk chip: its label, and a saturation that moves from gray (1) to red (10).

import assert from "node:assert/strict";
import { test } from "node:test";

class Node_ {}
class Text extends Node_ { constructor(text) { super(); this.text = text; } }
class Element extends Node_ {
  constructor() { super(); this.attrs = {}; this.children = []; this.className = ""; }
  setAttribute(key, value) { this.attrs[key] = String(value); }
  append(...nodes) { this.children.push(...nodes); }
  addEventListener() {}
  get textContent() { return this.children.map((child) => child.text ?? child.textContent).join(""); }
}
globalThis.Node = Node_;
globalThis.document = { createElement: () => new Element(), createTextNode: (text) => new Text(text) };

const { riskChip } = await import("../web/lib/format.js");

test("the chip reads Risk: X and its colour differs between 1 and 10", () => {
  const low = riskChip(1);
  const high = riskChip(10);
  assert.equal(low.textContent, "Risk: 1");
  assert.equal(high.textContent, "Risk: 10");
  assert.notEqual(low.attrs.style, high.attrs.style);
  assert.notEqual(riskChip(5).attrs.style, low.attrs.style);
  assert.match(low.attrs.style, /--risk-sat: 0\.000/);
  assert.match(high.attrs.style, /--risk-sat: 1\.000/);
  assert.equal(riskChip(""), null);
});

test("priority chips use the risk saturation for 10, 5 and 1", async () => {
  const { priorityChip } = await import("../web/lib/format.js");
  for (const [priority, risk, text] of [["high", 10, "High"], ["medium", 5, "Medium"], ["low", 1, "Low"]]) {
    const chip = priorityChip(priority);
    assert.equal(chip.attrs.style, riskChip(risk).attrs.style);
    assert.equal(chip.className, "chip risk");
    assert.equal(chip.textContent, `${text} priority`);
  }
});
