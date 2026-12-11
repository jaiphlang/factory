// The issue page has one two-column layout in every state: History on the right,
// the decision inside the left column, and every left-column panel the same width.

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
const posts = [];
globalThis.fetch = async (url, init = {}) => {
  if (init.method === "POST") posts.push({ url, ...JSON.parse(init.body) });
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
    id: "I-1", title: "Add a thing", state, safety: 6, plan: "### Approach\n\n- one", type, kind: "feature", tier: "deep", effort: "high",
    source: "human", created_at: "2026-01-01T00:00:00Z", history: [], thread: [], runs: [], body: "Please.", related: { blocks: [], children: [] },
    ...extra,
  };
  posts.length = 0;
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

test("the issue page shows Suggested safety N only when the field is set", async () => {
  await draw("queued");
  assert.equal(view.all().some((node) => /^Suggested safety /.test(node.textContent)), false);
  issue = { ...issue, suggested_safety: 7 };
  forgetSignature();
  view.replaceChildren();
  await issueView("I-1");
  await tick();
  const chip = view.all().find((node) => node.textContent === "Suggested safety 7");
  assert.ok(chip);
  assert.equal(chip.className, "chip scaled scale-4", "safety 7 is attention step 4");
});

test("a shipped issue shows its Shipped mark on its page; a landed one not shipped yet does not", async () => {
  const marks = () => view.all().filter((node) => node.textContent === "Shipped" && node.className.startsWith("chip"));
  await draw("done", "change", { commit: "abc1234def", base_branch: "main", shipped: { commit: "fed4321abc", at: "2026-11-26T11:42:00Z" } });
  assert.equal(marks().length, 1);
  assert.match(marks()[0].attrs.title, /fed4321/);
  await draw("done", "change", { commit: "abc1234def", base_branch: "main" });
  assert.equal(marks().length, 0);
});

test("a split issue names the part that blocks its chain", async () => {
  const grid = await draw("split", "change", {
    hold: "waiting for I-0002 (rejected)",
    related: {
      blocks: [],
      children: [
        { id: "I-0002", title: "API", state: "needs_info", created_at: "2", parent: "I-1" },
        { id: "I-0003", title: "Client", state: "ready", created_at: "3", parent: "I-1", child: "web", waiting: "waiting for I-0002 (rejected)" },
      ],
    },
  });
  assert.match(grid.textContent, /Split into separate issues/);
  assert.match(grid.textContent, /waiting for I-0002 \(rejected\)/);
  assert.match(grid.textContent, /for web/);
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

test("the decision panel is a direct child of the left stack, with no nested cols-2", async () => {
  for (const state of STATES) {
    const grid = await draw(state, "change", { cancellable: true, commit: "deadbeef1234" });
    const stack = grid.children[0];
    assert.ok(has(stack, "stack"), `${state} left column is the stack`);
    const panel = stack.children[0];
    assert.ok(panel && has(panel, "panel"), `${state} decision is a panel`);
    assert.equal(panel.parent, stack, `${state} decision is a direct child of the stack`);
    for (let at = panel.parent; at && at !== stack; at = at.parent) {
      assert.equal(has(at, "cols-2"), false, `${state} has no nested cols-2 between panel and stack`);
    }
    assert.equal(stack.all().some((node) => has(node, "cols-2")), false, `${state} stack has no nested cols-2`);
  }
});

test("Cancel run sits inside the working-state panel", async () => {
  const grid = await draw("building", "change", { cancellable: true });
  const panel = grid.children[0].children[0];
  const cancel = panel.querySelector('[data-cmd="cancel"]');
  assert.ok(cancel, "Cancel run is inside the working-state panel");
  assert.equal(cancel.textContent, "Cancel run");
  assert.ok(has(cancel, "danger") && has(cancel, "small"));
  cancel.click();
  await tick();
  assert.ok(posts.some((body) => body.action === "cancel"));
  assert.equal(document.getElementById("toast").textContent, "Cancel requested");
});

test("a non-cancellable working issue shows no box", async () => {
  const grid = await draw("building");
  assert.equal(view.querySelector('[data-cmd="cancel"]'), null);
  assert.equal(grid.children[0].textContent.includes("An agent is working on this."), false);
});

test("a question shows the plain Triage phase tag, not a Needs your answer chip", async () => {
  await draw("needs_info", "change", { question: "Where should this live?" });
  assert.equal(view.all().some((node) => /Needs your answer/.test(node.textContent)), false);
  const tag = view.all().find((node) => node.className === "chip phase phase-triage");
  assert.ok(tag);
  assert.equal(tag.textContent, "Triage");
  await draw("ready");
  assert.ok(view.all().some((node) => node.textContent === "Ready to build" && node.className.startsWith("chip")));
});
