import assert from "node:assert/strict";
import { test } from "node:test";

class FakeNode {}
class Element extends FakeNode {
  constructor(tag) {
    super();
    this.tag = tag;
    this.children = [];
    this.attrs = {};
    this.className = "";
  }
  append(...nodes) { this.children.push(...nodes); }
  setAttribute(key, value) { this.attrs[key] = String(value); }
  addEventListener() {}
}
globalThis.Node = FakeNode;
globalThis.document = {
  createElement: (tag) => new Element(tag),
  createElementNS: (ns, tag) => new Element(tag),
  createTextNode: (text) => ({ text }),
  getElementById: () => null,
};
globalThis.localStorage = { getItem: () => null, setItem() {} };

const { cellTitle, cellTone } = await import("./stats.js");

test("exactly twice the median stays plain, just over five times is red, and the median cell stays plain", () => {
  const run = { kind: "run", median: 10 };
  assert.equal(cellTone(20, run), "");
  assert.equal(cellTone(20.01, run), "stat-high");
  assert.equal(cellTone(50, run), "stat-high");
  assert.equal(cellTone(50.01, run), "stat-hot");
  assert.equal(cellTone(100, { ...run, column: "median" }), "");
  assert.equal(cellTitle(52, run), "5.2x this stage's median");
  assert.equal(cellTitle(52, { kind: "filed", median: 10 }), "5.2x this row's median");
  assert.equal(cellTitle(20, run), "");
});

test("wait rows: exactly 1 hour is yellow, exactly 4 hours is red, including the median", () => {
  const wait = { kind: "wait", median: 60, column: "median" };
  assert.equal(cellTone(59.99, wait), "");
  assert.equal(cellTone(60, wait), "stat-high");
  assert.equal(cellTone(239.99, wait), "stat-high");
  assert.equal(cellTone(240, wait), "stat-hot");
  assert.equal(cellTitle(60, wait), "over 1h");
  assert.equal(cellTitle(240, wait), "over 4h");
});
