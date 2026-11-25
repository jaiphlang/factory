import assert from "node:assert/strict";
import { test } from "node:test";

class Node_ {}
class Text extends Node_ {
  constructor(text) { super(); this.textContent = text; }
}
class Element extends Node_ {
  constructor() { super(); this.children = []; this.attrs = {}; this.className = ""; }
  get textContent() { return this.children.map((child) => child.textContent).join(""); }
  append(...nodes) { this.children.push(...nodes); }
  setAttribute(key, value) { this.attrs[key] = String(value); }
  addEventListener() {}
}
globalThis.Node = Node_;
globalThis.document = { createElement: () => new Element(), createTextNode: (text) => new Text(text) };

const { confidenceChip, qualityChip } = await import("../web/lib/format.js");

const policy = { min_confidence: 7, min_quality: 7, rebuild_below_quality: 5 };

// Whatever DOM stand-in the tests run on, find the chip's class and text.
function describe(node) {
  const cls = node.className;
  return { cls, text: node.textContent, title: node.attrs?.title };
}

test("confidence follows min_confidence", () => {
  const at = (score, p = policy) => describe(confidenceChip({ score, note: "why" }, p));
  assert.match(at(7).cls, /green/);
  assert.match(at(6).cls, /yellow/);
  assert.match(at(5).cls, /yellow/);
  assert.match(at(4).cls, /bad/);
  assert.equal(at(6).text, "Confidence 6");
  assert.equal(at(6).title, "why");
  assert.match(at(6, { ...policy, min_confidence: 5 }).cls, /green/);
});

test("quality follows min_quality and rebuild_below_quality", () => {
  const at = (score, p = policy) => describe(qualityChip({ score, note: "" }, p));
  assert.match(at(7).cls, /green/);
  assert.match(at(5).cls, /yellow/);
  assert.match(at(4).cls, /bad/);
  assert.equal(at(4).text, "Quality 4");
  assert.match(at(4, { ...policy, rebuild_below_quality: 3 }).cls, /yellow/);
});

test("unscored issues render without error and are never green", () => {
  assert.equal(confidenceChip(undefined, policy), null);
  assert.equal(qualityChip(null, policy), null);
  const chip = describe(confidenceChip({ score: null }, policy));
  assert.equal(chip.text, "Confidence not scored");
  assert.doesNotMatch(chip.cls, /green/);
});
