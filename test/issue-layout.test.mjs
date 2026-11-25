// The issue page has one two-column layout in every state: History on the right, the decision inside the left column.

import assert from "node:assert/strict";
import { test } from "node:test";

class FakeNode {}
class Text extends FakeNode {
  nodeType = 3;
  constructor(text) { super(); this.text = text; this.parent = null; }
  get textContent() { return this.text; }
  get parentNode() { return this.parent; }
  splitText(offset) {
    const next = new Text(this.text.slice(offset));
    this.text = this.text.slice(0, offset);
    const list = this.parent.children;
    list.splice(list.indexOf(this) + 1, 0, next);
    next.parent = this.parent;
    return next;
  }
}
class Element extends FakeNode {
  nodeType = 1;
  constructor(tag) {
    super();
    this.tag = tag; this.children = []; this.attrs = {}; this.listeners = {}; this.parent = null; this.value = ""; this.className = ""; this.hidden = false; this.disabled = false; this.checked = false;
  }
  get tagName() { return String(this.tag).toUpperCase(); }
  get parentNode() { return this.parent; }
  get childNodes() { return this.children; }
  get classList() { return { contains: (name) => this.className.split(/\s+/).includes(name), add() {}, remove() {} }; }
  get dataset() { return { keep: this.attrs["data-keep"] }; }
  get id() { return this.attrs.id ?? ""; }
  get textContent() { return this.children.map((child) => child.textContent).join(""); }
  getAttribute(key) { return key in this.attrs ? this.attrs[key] : null; }
  setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; }
  set textContent(text) { this.children = []; this.append(new Text(text)); }
  get nextElementSibling() {
    const list = this.parent?.children.filter((child) => child instanceof Element) ?? [];
    return list[list.indexOf(this) + 1] ?? null;
  }
  append(...nodes) { for (const node of nodes) { node.parent = this; this.children.push(node); } }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  insertBefore(node, before) {
    if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1);
    node.parent = this;
    const at = before ? this.children.indexOf(before) : this.children.length;
    if (at < 0) this.children.push(node);
    else this.children.splice(at, 0, node);
    return node;
  }
  appendChild(node) { return this.insertBefore(node, null); }
  focus() { document.activeElement = this; }
  setAttribute(key, value) { this.attrs[key] = String(value); }
  removeAttribute(key) { delete this.attrs[key]; }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  dispatchEvent(event) {
    for (const fn of this.listeners[event.type] ?? []) fn(event);
    this.parent?.dispatchEvent?.(event);
  }
  click() { this.dispatchEvent({ type: "click" }); }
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
const selection = {
  range: null,
  get isCollapsed() { return this.range == null; },
  get rangeCount() { return this.range ? 1 : 0; },
  getRangeAt(index) {
    if (index !== 0 || !this.range) throw new Error("no range");
    return this.range;
  },
  removeAllRanges() { this.range = null; },
};
const listeners = {};
globalThis.Node = FakeNode;
globalThis.document = {
  createElement: (tag) => new Element(tag),
  createTextNode: (text) => new Text(text),
  getElementById: (id) => slots[id] ?? null,
  activeElement: null,
  getSelection: () => selection,
  addEventListener: (type, fn) => { (listeners[type] ??= []).push(fn); },
  removeEventListener: (type, fn) => { listeners[type] = (listeners[type] ?? []).filter((item) => item !== fn); },
  dispatchEvent: (event) => { for (const fn of [...(listeners[event.type] ?? [])]) fn(event); },
};
globalThis.window = { scrollY: 0, scrollTo() {} };
globalThis.location = { hash: "#/issue/I-1" };
globalThis.localStorage = { getItem: () => "0", setItem() {} };

let issue;
globalThis.fetch = async (url) => {
  const body = url === "/api/issues/I-1" ? issue
    : url === "/api/status" ? { needs_you: [], setup: [], usage: { state: "ok" }, budget: {}, clone: {}, paused: false, policy: {} }
    : {};
  return { ok: true, status: 200, text: async () => JSON.stringify(body) };
};

const { issueView } = await import("../web/views/issue.js");
const { view, forgetSignature } = await import("../web/lib/state.js");

const tick = () => new Promise((done) => setTimeout(done, 5));
const draw = async (state, type = "change", extra = {}) => {
  issue = {
    id: "I-1", title: "Add a thing", state, risk: 5, plan: "### Approach\n\n- one", type, kind: "feature", tier: "deep", effort: "high",
    source: "human", created_at: "2026-01-01T00:00:00Z", history: [], thread: [], runs: [], body: "Please.", related: { blocks: [], children: [] }, ...extra,
  };
  forgetSignature();
  view.replaceChildren();
  await issueView("I-1");
  await tick();
  return view.all().find((node) => node.className.split(/\s+/).includes("cols-2"));
};
const has = (node, name) => node.className.split(/\s+/).includes(name);
const history = (grid) => grid.children.filter((node) => node.tag === "section" && node.textContent.startsWith("History"));

const STATES = ["queued", "triaging", "needs_info", "plan_review", "ready", "building", "built", "reviewing", "reviewed", "review", "merging",
  "approved", "landing", "done", "attention", "rejected", "reverted", "split", "delegated"];

for (const state of [...STATES, "flows"]) {
  test(`${state}: left stack, then History as the right column`, async () => {
    const grid = await draw(state === "flows" ? "queued" : state, state === "flows" ? "flows" : "change");
    assert.ok(grid, "two-column grid");
    assert.equal(grid.children.length, 2);
    assert.ok(has(grid.children[0], "stack"));
    assert.ok(has(grid.children[1], "history"));
    assert.equal(history(grid).length, 1);
    assert.equal(grid.children[1].textContent.startsWith("History"), true);
  });
}

test("the issue page shows Suggested risk N only when the field is set", async () => {
  await draw("queued");
  assert.equal(view.all().some((node) => /^Suggested risk /.test(node.textContent)), false);
  issue = { ...issue, suggested_risk: 4 };
  forgetSignature();
  view.replaceChildren();
  await issueView("I-1");
  await tick();
  assert.ok(view.all().some((node) => node.textContent === "Suggested risk 4"));
});

test("the decision panel is the first child of the left column", async () => {
  for (const state of ["plan_review", "review", "needs_info", "attention"]) {
    const grid = await draw(state);
    const first = grid.children[0].children[0];
    assert.ok(has(first, "decision"), `${state} decision first in the left column`);
    assert.equal(grid.children[1].all().some((node) => has(node, "decision")), false);
  }
  const done = await draw("done");
  assert.equal(done.all().some((node) => has(done, "decision") || has(node, "decision")), false);
});

test("the history shows that a replay kept your approval when only surrounding code changed", async () => {
  const note = "replayed on the new base; only surrounding code changed (files: src/a.js); your approval stands";
  const grid = await draw("approved", "change", { history: [{ at: "2026-01-02T00:00:00Z", from: "merging", to: "approved", by: "factory", note }] });
  assert.match(history(grid)[0].textContent, /only surrounding code changed \(files: src\/a\.js\); your approval stands/);
});
