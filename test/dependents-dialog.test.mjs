// Reject on an issue that others wait for: the dependents dialog, drawn by
// the real issue view on a small fake DOM with the API stubbed.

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
    this.tag = tag; this.children = []; this.attrs = {}; this.listeners = {}; this.parent = null;
    this.value = ""; this.className = ""; this.hidden = false; this.disabled = false; this.checked = false;
  }
  get classList() { return { contains: (name) => this.className.split(/\s+/).includes(name), add() {}, remove() {} }; }
  get dataset() { return { keep: this.attrs["data-keep"] }; }
  get id() { return this.attrs.id ?? ""; }
  get firstChild() { return this.children[0] ?? null; }
  get textContent() { return this.children.map((child) => child.textContent).join(""); }
  set textContent(text) { this.children = []; this.append(new Text(text)); }
  append(...nodes) { for (const node of nodes) { node.parent = this; this.children.push(node); } }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this); }
  setAttribute(key, value) { this.attrs[key] = String(value); }
  removeAttribute(key) { delete this.attrs[key]; }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  dispatchEvent(event) {
    if (!event.target) event.target = this;
    for (const fn of this.listeners[event.type] ?? []) fn(event);
    if (!event.cancelBubble) this.parent?.dispatchEvent?.(event);
  }
  click() { this.dispatchEvent({ type: "click" }); }
  focus() { document.activeElement = this; }
  all() { return this.children.flatMap((child) => (child instanceof Element ? [child, ...child.all()] : [])); }
  matches(selector) {
    const id = /^#(.+)$/.exec(selector);
    if (id) return this.attrs.id === id[1];
    const attr = /^\[([\w-]+)(?:="(.*)")?\]$/.exec(selector);
    return attr ? (attr[2] === undefined ? attr[1] in this.attrs : this.attrs[attr[1]] === attr[2]) : this.tag === selector;
  }
  querySelector(selector) { return this.all().find((node) => this.matches.call(node, selector) || node.matches(selector)) ?? null; }
  querySelectorAll(selector) { return this.all().filter((node) => node.matches(selector)); }
}

const body = new Element("body");
const slots = { view: new Element("main"), toast: new Element("div"), "page-error": new Element("div") };
globalThis.Node = FakeNode;
globalThis.document = {
  body,
  createElement: (tag) => new Element(tag),
  createTextNode: (text) => new Text(text),
  getElementById: (id) => slots[id] ?? null,
  activeElement: null,
};
globalThis.window = { scrollY: 0, scrollTo() {} };
globalThis.location = { hash: "#/issue/I-1" };
globalThis.localStorage = { getItem: () => "0", setItem() {} };

const issue = {
  id: "I-1", title: "Add a thing", state: "attention", failed_from: "ready", error: "the build failed",
  risk: 5, type: "change", kind: "feature", tier: "deep", effort: "high", source: "human",
  created_at: "2026-01-01T00:00:00Z", history: [], thread: [], runs: [], body: "Please.", related: { blocks: [] },
  dependents: [],
};
const posts = [];
globalThis.fetch = async (url, init = {}) => {
  if (init.method === "POST") {
    posts.push(JSON.parse(init.body));
    return { ok: true, status: 200, text: async () => "{}" };
  }
  const body = url === "/api/issues/I-1" ? issue
    : url === "/api/status" ? { needs_you: [], setup: [], usage: { state: "ok" }, budget: {}, clone: {}, paused: false, policy: {} }
    : url === "/api/issues" ? { issues: [] }
    : {};
  return { ok: true, status: 200, text: async () => JSON.stringify(body) };
};

const { issueView } = await import("../web/views/issue.js");
const { forgetSignature, hooks, view } = await import("../web/lib/state.js");

hooks.commands = [{ id: "issue-reject", keys: ["a", "r"] }];
const tick = () => new Promise((done) => setTimeout(done, 5));
const overlay = () => body.children.find((node) => node.className === "overlay") ?? null;
const dialog = () => overlay()?.children[0] ?? null;
const radio = (id, choice) => overlay()?.all().find((node) => node.tag === "input" && node.attrs["data-issue"] === id && node.attrs["data-choice"] === choice);
const dialogButton = (label) => overlay()?.all().find((node) => node.tag === "button" && node.textContent === label);
const press = (node, key) => {
  const event = { type: "keydown", key, target: node, cancelBubble: false, preventDefault() {}, stopPropagation() { event.cancelBubble = true; } };
  node.dispatchEvent(event);
};

async function load(dependents) {
  issue.dependents = dependents;
  issue.state = "attention";
  delete issue.patch;
  delete issue.review;
  posts.length = 0;
  forgetSignature();
  view.replaceChildren();
  overlay()?.remove();
  await issueView("I-1");
  await tick();
}

const one = [{ id: "I-2", title: "Keep runs on the remote host", state: "ready" }];
const two = [
  { id: "I-2", title: "Keep runs on the remote host", state: "ready" },
  { id: "I-3", title: "A chain further down", state: "building" },
];

test("with no dependents, Reject does not open a dialog", async () => {
  await load([]);
  view.querySelector('[data-cmd="reject"]').click();
  await tick();
  assert.equal(overlay(), null);
  assert.deepEqual(posts[0], { action: "reject" });
});

test("one dependent shows the dialog without an All row", async () => {
  await load(one);
  view.querySelector('[data-cmd="reject"]').click();
  await tick();
  const box = dialog();
  assert.ok(box);
  assert.equal(box.all().find((node) => node.tag === "h2").textContent, "1 issue depends on this one");
  assert.match(box.textContent, /Choose what happens to each when you reject it\./);
  assert.match(box.textContent, /I-2 Keep runs on the remote host · Ready to build/);
  assert.equal(box.all().some((node) => node.tag === "td" && node.textContent === "All"), false);
  assert.equal(radio("I-2", "triage").checked, true);
  assert.equal(radio("I-2", "reject").checked, false);
});

test("two dependents show All, defaulted to triage", async () => {
  await load(two);
  view.querySelector('[data-cmd="reject"]').click();
  await tick();
  const box = dialog();
  assert.equal(box.all().find((node) => node.tag === "h2").textContent, "2 issues depend on this one");
  assert.ok(box.all().some((node) => node.tag === "td" && node.textContent === "All"));
  assert.match(box.textContent, /I-3 A chain further down · Building/);
  for (const id of ["I-2", "I-3", "all"]) {
    assert.equal(radio(id, "triage").checked, true);
    assert.equal(radio(id, "reject").checked, false);
  }
});

test("Reject posts triage for every row by default", async () => {
  await load(two);
  view.querySelector('[data-cmd="reject"]').click();
  await tick();
  dialogButton("Reject").click();
  await tick();
  assert.equal(overlay(), null);
  assert.deepEqual(posts[0], { action: "reject", dependents: { "I-2": "triage", "I-3": "triage" } });
});

test("choosing Reject too sends reject for that row", async () => {
  await load(two);
  view.querySelector('[data-cmd="reject"]').click();
  await tick();
  radio("I-2", "reject").click();
  assert.equal(radio("I-2", "reject").checked, true);
  assert.equal(radio("I-2", "triage").checked, false);
  assert.equal(radio("I-3", "triage").checked, true);
  dialogButton("Reject").click();
  await tick();
  assert.deepEqual(posts[0], { action: "reject", dependents: { "I-2": "reject", "I-3": "triage" } });
});

test("All is mixed when the rows differ, and sets every row", async () => {
  await load(two);
  view.querySelector('[data-cmd="reject"]').click();
  await tick();
  radio("I-2", "reject").click();
  const allRow = overlay().all().find((node) => node.tag === "tr" && "data-all" in node.attrs);
  assert.equal("data-mixed" in allRow.attrs, true);
  assert.equal(radio("all", "triage").checked, false);
  assert.equal(radio("all", "reject").checked, false);
  radio("all", "reject").click();
  assert.equal("data-mixed" in allRow.attrs, false);
  assert.equal(radio("I-2", "reject").checked, true);
  assert.equal(radio("I-3", "reject").checked, true);
  assert.equal(radio("all", "reject").checked, true);
});

test("Esc cancels without a request", async () => {
  await load(one);
  view.querySelector('[data-cmd="reject"]').click();
  await tick();
  press(dialog(), "Escape");
  await tick();
  assert.equal(overlay(), null);
  assert.equal(posts.length, 0);
});

test("arrows and space choose in the table, Enter confirms", async () => {
  await load(two);
  view.querySelector('[data-cmd="reject"]').click();
  await tick();
  press(radio("I-2", "triage"), "ArrowRight");
  assert.equal(document.activeElement, radio("I-2", "reject"));
  press(radio("I-2", "reject"), " ");
  assert.equal(radio("I-2", "reject").checked, true);
  press(dialog(), "Enter");
  await tick();
  assert.deepEqual(posts[0], { action: "reject", dependents: { "I-2": "reject", "I-3": "triage" } });
});

test("the reject note is posted with the dependents map", async () => {
  issue.state = "review";
  issue.patch = { check: "passed" };
  issue.review = { recommendation: "merge", summary: "Looks fine.", notes: "Small notes." };
  issue.merge = { reasons: ["Medium risk"] };
  issue.dependents = one;
  issue.base_branch = "main";
  posts.length = 0;
  forgetSignature();
  view.replaceChildren();
  overlay()?.remove();
  await issueView("I-1");
  await tick();
  const field = view.querySelector("#note-changes");
  field.value = "not this";
  field.dispatchEvent({ type: "input" });
  view.querySelector('[data-cmd="reject"]').click();
  await tick();
  radio("I-2", "reject").click();
  dialogButton("Reject").click();
  await tick();
  assert.deepEqual(posts[0], { action: "reject", text: "not this", dependents: { "I-2": "reject" } });
});
