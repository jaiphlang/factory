// History field-change rows: one line with field, from → to and who, in
// time order with the other entries. An old issue with none still renders.
// More than three events: the latest three stay open; earlier ones open on click.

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
  all() { return this.children.flatMap((child) => (child instanceof Element ? [child, ...child.all()] : [])); }
  matches(selector) {
    if (selector.startsWith(".")) return this.className.split(/\s+/).includes(selector.slice(1));
    return this.tag === selector;
  }
  querySelector(selector) { return this.all().find((node) => node.matches(selector)) ?? null; }
  querySelectorAll(selector) { return this.all().filter((node) => node.matches(selector)); }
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

test("an approval note that starts with risk still renders as the approval", () => {
  const node = timeline(issue([
    { at: "2026-01-01T00:00:00Z", from: "reviewed", to: "approved", by: "agent",
      note: "risk 2 is within your threshold, agent recommends landing, guardrails pass: landing without review" },
  ]));
  assert.match(node.textContent, /Changes approved/);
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

test("three or fewer history events stay fully open with no fold control", () => {
  const node = timeline(issue([
    { at: "2026-01-01T00:00:00Z", from: "", to: "queued", by: "human", note: "created" },
    { at: "2026-01-01T00:00:01Z", from: "queued", to: "triaging", by: "factory", note: "starting" },
    { at: "2026-01-01T00:00:02Z", from: "triaging", to: "ready", by: "triage", note: "plan" },
  ]));
  assert.equal(node.tag, "ul");
  assert.equal(node.querySelector("details"), null);
  assert.equal(node.querySelectorAll("li").length, 3);
});

test("more than three history events show the latest three; earlier ones open on click", () => {
  const node = timeline(issue([
    { at: "2026-01-01T00:00:00Z", from: "", to: "queued", by: "human", note: "created" },
    { at: "2026-01-01T00:00:01Z", from: "queued", to: "triaging", by: "factory", note: "starting" },
    { at: "2026-01-01T00:00:02Z", from: "triaging", to: "ready", by: "triage", note: "plan" },
    { at: "2026-01-01T00:00:03Z", from: "ready", to: "building", by: "factory", note: "build" },
    { at: "2026-01-01T00:00:04Z", from: "building", to: "built", by: "agent", note: "done" },
  ]));
  const fold = node.querySelector("details");
  assert.ok(fold);
  assert.equal(fold.querySelector("summary").textContent, "2 earlier");
  const earlier = fold.querySelectorAll("li").map((li) => li.textContent);
  assert.match(earlier[0], /Queued/);
  assert.match(earlier[1], /Triaging/);
  assert.equal(earlier.length, 2);
  const open = node.children.find((child) => child.tag === "ul" && !fold.all().includes(child));
  const visible = open.querySelectorAll("li").map((li) => li.textContent);
  assert.equal(visible.length, 3);
  assert.match(visible[0], /Ready to build/);
  assert.match(visible[1], /Building/);
  assert.match(visible[2], /Waiting for agent review/);
  assert.match(node.textContent, /Queued.*Triaging.*Ready to build.*Building.*Waiting for agent review/s);
});
