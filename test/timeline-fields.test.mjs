// The History folds the field changes triage made into the "Ready to build"
// entry as tags; other field changes stay as entries of their own.

import assert from "node:assert/strict";
import { test } from "node:test";

class FakeNode {}
class Text extends FakeNode {
  constructor(text) { super(); this.text = text; this.parent = null; }
  get textContent() { return this.text; }
}
class Element extends FakeNode {
  constructor(tag) {
    super();
    this.tag = tag; this.children = []; this.attrs = {}; this.listeners = {}; this.parent = null; this.value = ""; this.className = ""; this.hidden = false;
    this.style = { setProperty() {} };
  }
  get classList() { return { contains: (name) => this.className.split(/\s+/).includes(name), add() {}, remove() {} }; }
  get dataset() { return { keep: this.attrs["data-keep"] }; }
  get id() { return this.attrs.id ?? ""; }
  get textContent() { return this.children.map((child) => child.textContent).join(""); }
  set textContent(text) { this.children = []; this.append(new Text(text)); }
  get nextElementSibling() {
    const list = this.parent?.children.filter((child) => child instanceof Element) ?? [];
    return list[list.indexOf(this) + 1] ?? null;
  }
  append(...nodes) { for (const node of nodes) { node.parent = this; this.children.push(node); } }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  setAttribute(key, value) { this.attrs[key] = String(value); }
  getAttribute(key) { return this.attrs[key] ?? null; }
  removeAttribute(key) { delete this.attrs[key]; }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  dispatchEvent(event) {
    for (const fn of this.listeners[event.type] ?? []) fn(event);
    this.parent?.dispatchEvent?.(event);
  }
  all() { return this.children.flatMap((child) => (child instanceof Element ? [child, ...child.all()] : [])); }
  matches(selector) {
    const id = /^#(.+)$/.exec(selector);
    if (id) return this.attrs.id === id[1];
    const attr = /^\[([\w-]+)(?:="(.*)")?\]$/.exec(selector);
    return attr ? (attr[2] === undefined ? attr[1] in this.attrs : this.attrs[attr[1]] === attr[2]) : this.tag === selector;
  }
  querySelector(selector) { return this.all().find((node) => node.matches(selector)) ?? null; }
  querySelectorAll(selector) { return this.all().filter((node) => node.matches(selector)); }
}

globalThis.Node = FakeNode;
globalThis.document = {
  documentElement: new Element("html"),
  createElement: (tag) => new Element(tag),
  createElementNS: (ns, tag) => new Element(tag),
  createTextNode: (text) => new Text(text),
  getElementById: () => null,
  activeElement: null,
};
globalThis.window = { scrollY: 0, scrollTo() {} };
globalThis.location = { hash: "#/" };
globalThis.localStorage = { getItem: () => null, setItem() {} };

const field = (at, f, from, to, by) => ({ at, by, field: f, from, to, note: `${f} ${from} → ${to}` });
const ready = { at: "2026-01-01T00:00:03Z", by: "triage", to: "ready", note: "planned; plan auto-approved (risk 2)" };
const triaged = [
  field("2026-01-01T00:00:01Z", "risk", "", "2", "triage"),
  field("2026-01-01T00:00:01Z", "priority", "medium", "high", "triage"),
  field("2026-01-01T00:00:02Z", "tier", "", "quick", "triage"),
  field("2026-01-01T00:00:02Z", "effort", "", "low", "triage"),
  field("2026-01-01T00:00:02Z", "after", "", "I-0042", "triage"),
  ready,
];
const render = async (history) => (await import("../web/views/timeline.js")).timeline({ history, thread: [], runs: [] });

const chipsOf = (node) => node.all().filter((el) => /\bchip\b/.test(el.className));

test("triage field changes fold into the Ready to build entry as tags", async () => {
  const view = await render(triaged);
  assert.equal(view.all().filter((node) => node.tag === "li").length, 1);
  const text = view.textContent;
  assert.match(text, /Ready to build · planned; plan auto-approved/);
  assert.doesNotMatch(text, /\(risk/);
  for (const tag of ["Risk: 2", "High priority", "quick · low", "After I-0042"]) assert.ok(text.includes(tag), tag);
  const chips = chipsOf(view);
  const risk = chips.find((el) => el.textContent === "Risk: 2");
  const priority = chips.find((el) => el.textContent === "High priority");
  const agent = chips.find((el) => el.textContent === "quick · low");
  assert.equal(risk.className, "chip risk scale-2");
  assert.equal(priority.className, "chip risk scale-8");
  assert.equal(agent.className, "chip");
  const link = view.all().find((node) => node.tag === "a");
  assert.equal(link.attrs.href, "#/issue/I-0042");
  assert.equal(link.attrs.title, undefined);
});

test("a later manual change is its own entry", async () => {
  const view = await render([...triaged, field("2026-01-01T00:00:09Z", "risk", "2", "5", "human")]);
  const rows = view.all().filter((node) => node.tag === "li");
  assert.equal(rows.length, 2);
  assert.match(rows[1].textContent, /Risk: 2 -> Risk: 5 · human/);
  const chips = chipsOf(rows[1]);
  assert.equal(chips[0].textContent, "Risk: 2");
  assert.equal(chips[0].className, "chip risk scale-2");
  assert.equal(chips[1].textContent, "Risk: 5");
  assert.equal(chips[1].className, "chip risk scale-5");
});

test("a later priority change uses the standard chip", async () => {
  const view = await render([...triaged, field("2026-01-01T00:00:09Z", "priority", "medium", "high", "human")]);
  const rows = view.all().filter((node) => node.tag === "li");
  assert.equal(rows.length, 2);
  const chips = chipsOf(rows[1]);
  assert.equal(chips[0].textContent, "Medium priority");
  assert.equal(chips[0].className, "chip risk scale-5");
  assert.equal(chips[1].textContent, "High priority");
  assert.equal(chips[1].className, "chip risk scale-8");
});

test("a triage change with no state change after it stays separate", async () => {
  const view = await render(triaged.slice(0, 1));
  assert.match(view.textContent, /no risk -> Risk: 2 · triage/);
  const chips = chipsOf(view);
  assert.equal(chips[0].textContent, "no risk");
  assert.equal(chips[0].className, "chip");
  assert.equal(chips[1].textContent, "Risk: 2");
  assert.equal(chips[1].className, "chip risk scale-2");
});

test("an empty from-value is no priority, not medium", async () => {
  const view = await render([field("2026-01-01T00:00:01Z", "priority", "", "high", "human")]);
  assert.match(view.textContent, /no priority -> High priority/);
  assert.doesNotMatch(view.textContent, /Medium priority/);
  const chips = chipsOf(view);
  assert.equal(chips[0].textContent, "no priority");
  assert.equal(chips[0].className, "chip");
  assert.equal(chips[1].textContent, "High priority");
  assert.equal(chips[1].className, "chip risk scale-8");
});

test("a history without field entries renders as before", async () => {
  const view = await render([ready]);
  assert.equal(view.all().filter((node) => node.tag === "li").length, 1);
  assert.match(view.textContent, /Ready to build · planned; plan auto-approved \(risk 2\)/);
});
