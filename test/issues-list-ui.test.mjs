// The issue list view: newest-first default, the sort toggle, the debounced
// filter, the empty state, the tools staying out of the tablist, and the typed
// text and focus surviving a redraw.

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
  scrollIntoView(opts) { this.scrolled = opts; }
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

const slots = { view: new Element("main"), toast: new Element("div"), "page-error": new Element("div") };
const root = new Element("html");
globalThis.Node = FakeNode;
globalThis.document = {
  documentElement: root,
  createElement: (tag) => new Element(tag),
  createElementNS: (ns, tag) => new Element(tag),
  createTextNode: (text) => new Text(text),
  getElementById: (id) => slots[id] ?? slots.view.all().find((node) => node.attrs.id === id) ?? null,
  activeElement: null,
};
globalThis.window = { scrollY: 0, scrollTo() {} };
globalThis.location = { hash: "#/" };
globalThis.localStorage = { getItem: () => null, setItem() {} };

Element.prototype.focus = function focus() { document.activeElement = this; };
Element.prototype.setSelectionRange = function setSelectionRange() {};

const status = {
  counts: {},
  needs_you: [],
  in_flight: [],
  policy: { max_parallel_builds: 1, risk_threshold: 5, auto_land: "low", auto_land_max_lines: 200, usage_gate: true, max_review_fixes: 2, max_runs_per_day: 50 },
  budget: { used: 1, limit: 50, exhausted: false },
  usage: { enabled: false, state: "", probing: false },
  clone: { workspace: "/repo", path: "/clone", ahead: 0, ahead_issues: [], ship: { def: "ship", description: "Fast-forwards your checkout" } },
  base_branch: "main",
  paused: false,
  setup: [],
};
let issues = [
  { id: "I-0001", title: "Fix login", state: "ready", created_at: "2026-01-01T00:00:00Z" },
  { id: "I-0002", title: "Dark theme", state: "ready", created_at: "2026-02-01T00:00:00Z" },
  { id: "I-0003", title: "Add export", state: "done", created_at: "2026-03-01T00:00:00Z" },
  { id: "I-0004", title: "Dark export", state: "ready", created_at: "2026-04-01T00:00:00Z" },
];
globalThis.fetch = async (url) => {
  const body = url === "/api/issues" ? { issues } : url === "/api/status" ? status : {};
  return { ok: true, status: 200, text: async () => JSON.stringify(body) };
};

const { issuesView } = await import("../web/views/issues.js");
const { forgetSignature, ui, view } = await import("../web/lib/state.js");

const draw = async () => { forgetSignature(); await issuesView(); };
const rows = () => view.all().filter((node) => node.className.split(" ").includes("list")).flatMap((list) => list.children.map((row) => row.textContent));
const order = () => rows().map((text) => /I-000\d/.exec(text)?.[0]);
const sortButton = () => view.querySelector('[aria-label="Sort by date"]');
const box = () => view.querySelector('[data-keep="issue-query"]');
const type = (text) => { box().value = text; box().dispatchEvent({ type: "input", target: box() }); };

test("the list is newest first, and the sort button flips it and back", async () => {
  ui.listFilter = "open";
  await draw();
  assert.deepEqual(order(), ["I-0004", "I-0002", "I-0001"]);
  assert.equal(sortButton().textContent, "Newest first");
  sortButton().dispatchEvent({ type: "click" });
  await draw();
  assert.deepEqual(order(), ["I-0001", "I-0002", "I-0004"]);
  assert.equal(sortButton().textContent, "Oldest first");
  sortButton().dispatchEvent({ type: "click" });
  await draw();
  assert.deepEqual(order(), ["I-0004", "I-0002", "I-0001"]);
});

test("the search box and sort button sit beside the tablist, not in it", async () => {
  await draw();
  const tablist = view.querySelector('[role="tablist"]');
  assert.ok(tablist);
  assert.ok(!tablist.all().some((node) => node === box() || node === sortButton()));
  assert.equal(tablist.children.every((node) => node.attrs.role === "tab"), true);
});

test("typing filters after the pause, clearing restores, and the text and focus survive the redraw", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  ui.listFilter = "open";
  await draw();
  document.activeElement = box();
  type("dark");
  t.mock.timers.tick(200);
  assert.equal(order().length, 3, "still waiting");
  t.mock.timers.tick(50);
  await draw();
  assert.deepEqual(order(), ["I-0004", "I-0002"]);
  assert.equal(box().value, "dark");
  assert.equal(document.activeElement, box());
  type("");
  t.mock.timers.tick(250);
  await draw();
  assert.equal(order().length, 3);
});

test("a filter with no match says so; an empty tab keeps its own message", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  ui.listFilter = "open";
  await draw();
  type("zzzz");
  t.mock.timers.tick(250);
  await draw();
  assert.match(view.textContent, /No issues match\./);
  assert.doesNotMatch(view.textContent, /No issues here\./);
  type("");
  t.mock.timers.tick(250);
  ui.listFilter = "you";
  await draw();
  assert.match(view.textContent, /Nothing is waiting for you\./);
});
