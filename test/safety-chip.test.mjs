// The safety chip: its label, and a scale class from the plain chip (safety 10,
// step 1) to red (safety 1, step 10).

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

const { safetyChip, suggestedSafetyChip } = await import("../web/lib/format.js");

test("the chip reads Safety: X", () => {
  assert.equal(safetyChip(1).textContent, "Safety: 1");
  assert.equal(safetyChip(10).textContent, "Safety: 10");
  assert.equal(safetyChip(""), null);
});

test("safety chips carry step 11 - safety as a class: safety 10 is plain, safety 1 is red", () => {
  for (let n = 1; n <= 10; n++) assert.equal(safetyChip(n).className, `chip scaled scale-${11 - n}`);
});

test("suggested safety uses the same scale, labelled as the suggestion", () => {
  const chip = suggestedSafetyChip(4);
  assert.equal(chip.textContent, "Suggested safety 4");
  assert.equal(chip.className, "chip scaled scale-7");
  assert.equal(suggestedSafetyChip(""), null);
});

test("priority chips sit on the same scale: lowest 1, low 3, medium 5, high 8, very high 10", async () => {
  const { priorityChip } = await import("../web/lib/format.js");
  const cases = [["lowest", 1, "Lowest"], ["low", 3, "Low"], ["medium", 5, "Medium"], ["high", 8, "High"], ["very high", 10, "Very high"], ["unknown", 5, "Unknown"]];
  for (const [priority, step, text] of cases) {
    const chip = priorityChip(priority);
    assert.equal(chip.className, `chip scaled scale-${step}`);
    if (priority !== "unknown") assert.equal(chip.textContent, `${text} priority`);
  }
});
