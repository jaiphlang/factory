// The change review card, drawn by the real issue view on a small fake DOM
// (there is no browser in the test suite) with the API stubbed.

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
globalThis.Node = FakeNode;
globalThis.document = { createElement: (tag) => new Element(tag), createTextNode: (text) => new Text(text), getElementById: (id) => slots[id] ?? null, activeElement: null };
globalThis.window = { scrollY: 0, scrollTo() {} };
globalThis.location = { hash: "#/issue/I-1" };
globalThis.localStorage = { getItem: () => "0", setItem() {} };

const issue = {
  id: "I-1", title: "Add a thing", state: "review", risk: "medium", patch: { check: "passed" }, review: { recommendation: "merge", summary: "Looks fine." }, merge: { reasons: ["Medium risk"] }, base_branch: "main", type: "feature", source: "human",
  created_at: "2026-01-01T00:00:00Z", history: [], thread: [], runs: [], body: "Please.", related: { blocks: [] },
};
const posts = [];
globalThis.fetch = async (url, init = {}) => {
  if (init.method === "POST") posts.push(JSON.parse(init.body));
  const body = url === "/api/issues/I-1" ? issue
    : url === "/api/status" ? { needs_you: [], setup: [], usage: { state: "ok" }, budget: {}, clone: {}, paused: false, policy: {} }
    : {};
  return { ok: true, status: 200, text: async () => JSON.stringify(body) };
};

const { issueView } = await import("../web/views/issue.js");
const { hooks, view } = await import("../web/lib/state.js");
const { forgetSignature } = await import("../web/lib/state.js");

const tick = () => new Promise((done) => setTimeout(done, 5));
const draw = async () => { forgetSignature(); await issueView("I-1"); await tick(); };
// A page load: nothing typed earlier is on screen.
const load = async () => { view.replaceChildren(); await draw(); };
const type = (node, text) => { node.value = text; node.dispatchEvent({ type: "input" }); };
const button = (name) => view.querySelector(`[data-cmd="${name}"]`);
const card = () => view.querySelector("section");
const text = (label) => view.all().find((node) => node.tag === "button" && node.textContent.startsWith(label));

test("the card has no kicker and keeps the reasons and the reviewing agent", async () => {
  await load();
  const decision = view.all().find((node) => node.className.includes("decision"));
  assert.ok(!decision.all().some((node) => node.className.includes("kicker")));
  assert.ok(!decision.textContent.includes("Patch review"));
  assert.ok(decision.textContent.includes("Medium risk"));
  assert.ok(decision.textContent.includes("The reviewing agent recommends"));
});

test("the open-next toggle comes after the buttons", async () => {
  await load();
  const order = view.all();
  const toggle = order.find((node) => node.tag === "input" && node.attrs.type !== "file");
  assert.ok(order.indexOf(toggle) > order.indexOf(button("reject")));
});

test("typing feedback swaps Approve and merge for Request changes", async () => {
  await load();
  posts.length = 0;
  const field = view.querySelector("#note-changes");
  assert.equal(button("approve").hidden, false);
  assert.equal(button("send-back").hidden, true);
  type(field, "  ");
  assert.equal(button("approve").hidden, false);
  type(field, "rename it");
  assert.equal(button("approve").hidden, true);
  assert.equal(button("send-back").hidden, false);
  assert.equal(button("send-back").textContent, "Request changes");
  assert.ok(button("send-back").className.includes("go"));
  hooks.commands = [];
  button("send-back").click();
  await tick();
  assert.deepEqual(posts[0], { action: "request_changes", text: "rename it" });
  type(field, "");
  assert.equal(button("approve").hidden, false);
  assert.equal(button("send-back").hidden, true);
});

test("Reject sends the typed text", async () => {
  await load();
  posts.length = 0;
  type(view.querySelector("#note-changes"), "no");
  hooks.commands = [];
  button("reject").click();
  await tick();
  assert.deepEqual(posts[0], { action: "reject", text: "no" });
});

test("the approve shortcut does nothing while Approve is hidden", async () => {
  await load();
  const { buildCommands } = await import("../web/views/commands.js");
  const approve = buildCommands().find((command) => command.id === "issue-approve");
  assert.equal(approve.when(), true);
  const field = view.querySelector("#note-changes");
  type(field, "needs work");
  assert.equal(approve.when(), false);
  type(field, "");
  assert.equal(approve.when(), true);
});
