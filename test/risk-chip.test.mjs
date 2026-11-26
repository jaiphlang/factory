// The risk chip: its label, and a scale class from the plain chip (1) to red (10).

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

const { riskChip, suggestedRiskChip } = await import("../web/lib/format.js");

test("the chip reads Risk: X", () => {
  const low = riskChip(1);
  const high = riskChip(10);
  assert.equal(low.textContent, "Risk: 1");
  assert.equal(high.textContent, "Risk: 10");
  assert.equal(riskChip(""), null);
});

test("risk chips carry their scale step as a class, 1 to 10", () => {
  for (let n = 1; n <= 10; n++) assert.equal(riskChip(n).className, `chip risk scale-${n}`);
});

test("suggested risk uses the same scale, labelled as the suggestion", () => {
  const chip = suggestedRiskChip(7);
  assert.equal(chip.textContent, "Suggested risk 7");
  assert.equal(chip.className, "chip risk scale-7");
  assert.equal(suggestedRiskChip(""), null);
});

test("priority chips sit on the risk scale: lowest 1, low 3, medium 5, high 8, very high 10", async () => {
  const { priorityChip } = await import("../web/lib/format.js");
  const cases = [["lowest", 1, "Lowest"], ["low", 3, "Low"], ["medium", 5, "Medium"], ["high", 8, "High"], ["very high", 10, "Very high"], ["unknown", 5, "Unknown"]];
  for (const [priority, step, text] of cases) {
    const chip = priorityChip(priority);
    assert.equal(chip.className, `chip risk scale-${step}`);
    if (priority !== "unknown") assert.equal(chip.textContent, `${text} priority`);
  }
});
