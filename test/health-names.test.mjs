// Health, the banner and the shared author name call the hung-run doctor Dr. Watson.

import assert from "node:assert/strict";
import { test } from "node:test";

class Text { constructor(text) { this.text = text; } get textContent() { return this.text; } }
class Element {
  constructor(tag) { this.tag = tag; this.children = []; this.attrs = {}; this.style = { setProperty() {} }; }
  get textContent() { return this.children.map((child) => child.textContent).join(""); }
  append(...nodes) { this.children.push(...nodes); }
  setAttribute(key, value) { this.attrs[key] = String(value); }
  addEventListener() {}
}
globalThis.Node = Element;
globalThis.document = { getElementById: () => null, querySelector: () => null, createElement: (tag) => new Element(tag), createElementNS: (ns, tag) => new Element(tag), createTextNode: (text) => new Text(text) };

const { healthBanner, healthPanel } = await import("../web/views/health.js");
const { byName } = await import("../web/lib/format.js");

const at = new Date().toISOString();
const health = { findings: [], idle: null, pause: null, interventions: [{ at, by: "doctor", issue: "I-0007", text: "Dr. Watson killed a hung process of build run 3f2a9c1e." }] };

test("the Health panel and banner name Dr. Watson, not doctor", () => {
  const panel = healthPanel({ health }).textContent;
  assert.match(panel, /Dr\. Watson, an agent that diagnoses hung runs/);
  assert.match(panel, /build run 3f2a9c1e\. · Dr\. Watson · /);
  const banner = healthBanner({ health }).textContent;
  assert.match(banner, /\(Dr\. Watson, /);
  assert.doesNotMatch(panel + banner, /\bdoctor\b/);
});

test("byName maps only the doctor", () => {
  assert.equal(byName("doctor"), "Dr. Watson");
  assert.equal(byName("factory"), "factory");
});
