// History field-change rows: one line with field, from → to and who, in
// time order with the other entries. An old issue with none still renders.

import assert from "node:assert/strict";
import { test } from "node:test";

class FakeNode {}
class Text extends FakeNode {
  constructor(text) { super(); this.text = String(text); }
  get textContent() { return this.text; }
}
class Element extends FakeNode {
  constructor(tag) {
    super();
    this.tag = tag; this.children = []; this.attrs = {}; this.className = "";
  }
  setAttribute(key, value) { this.attrs[key] = String(value); }
  addEventListener() {}
  append(...nodes) {
    for (const node of nodes) this.children.push(node);
  }
  get textContent() { return this.children.map((child) => child.textContent).join(""); }
  set textContent(text) { this.children = [new Text(text)]; }
}

globalThis.Node = FakeNode;
globalThis.document = {
  createElement: (tag) => new Element(tag),
  createTextNode: (text) => new Text(text),
  getElementById: () => null,
};
globalThis.window = { scrollY: 0, scrollTo() {} };
globalThis.location = { hash: "#/" };
globalThis.localStorage = { getItem: () => null, setItem() {} };

const { timeline } = await import("./timeline.js");

const issue = (history) => ({ history, thread: [], runs: [] });

test("a field-change history entry is one line with field, from → to and who", () => {
  const node = timeline(issue([
    { at: "2026-01-01T00:00:01Z", field: "priority", from: "medium", to: "low", by: "human", note: "priority medium → low" },
  ]));
  assert.match(node.textContent, /Medium priority -> Low priority · human/);
});

test("an old issue with no field-change entries still renders its state history", () => {
  const node = timeline(issue([
    { at: "2026-01-01T00:00:00Z", from: "", to: "queued", by: "human", note: "created from human" },
  ]));
  assert.match(node.textContent, /Queued/);
  assert.doesNotMatch(node.textContent, /priority |tier |effort |risk |after /);
});

test("an Approved note that starts with risk still renders as Approved", () => {
  const node = timeline(issue([
    { at: "2026-01-01T00:00:00Z", from: "reviewed", to: "approved", by: "agent",
      note: "risk 2 is within your threshold, agent recommends landing, guardrails pass: landing without review" },
  ]));
  assert.match(node.textContent, /Approved/);
  assert.match(node.textContent, /risk 2 is within your threshold/);
  assert.doesNotMatch(node.textContent, /risk 2 → approved/);
});

test("a field-change entry appears in time order with the other events", () => {
  const node = timeline(issue([
    { at: "2026-01-01T00:00:00Z", from: "", to: "queued", by: "human", note: "created from human" },
    { at: "2026-01-01T00:00:01Z", field: "priority", from: "medium", to: "low", by: "human", note: "priority medium → low" },
    { at: "2026-01-01T00:00:02Z", from: "queued", to: "triaging", by: "factory", note: "starting triage" },
  ]));
  const text = node.textContent;
  const queued = text.indexOf("Queued");
  const change = text.indexOf("Medium priority -> Low priority");
  const triaging = text.indexOf("Triaging");
  assert.ok(queued >= 0 && change > queued && triaging > change);
});
