// The priority tag on the issue page and the separate relation lines, on a small fake DOM.

import assert from "node:assert/strict";
import { test } from "node:test";

class FakeNode {}
class Text extends FakeNode {
  constructor(text) { super(); this.text = text; }
  get textContent() { return this.text; }
}
class Element extends FakeNode {
  constructor(tag) { super(); this.tag = tag; this.children = []; this.attrs = {}; this.listeners = {}; this.className = ""; this.value = ""; this.hidden = false; this.parent = null; }
  get textContent() { return this.children.map((child) => child.textContent).join(""); }
  append(...nodes) { for (const node of nodes) { node.parent = this; this.children.push(node); } }
  setAttribute(key, value) { this.attrs[key] = String(value); if (key === "hidden") this.hidden = true; }
  replaceChildren() {}
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  focus() { document.activeElement = this; }
  contains(node) { for (let at = node; at; at = at.parent) if (at === this) return true; return false; }
  all() { return this.children.flatMap((child) => (child instanceof Element ? [child, ...child.all()] : [])); }
  querySelector(selector) { return this.all().find((node) => node.tag === selector) ?? null; }
}
const listeners = {};
globalThis.Node = FakeNode;
globalThis.window = { scrollY: 0, scrollTo() {} };
globalThis.location = { hash: "" };
globalThis.document = {
  createElement: (tag) => new Element(tag),
  getElementById: () => new Element("main"),
  createElementNS: (ns, tag) => new Element(tag),
  createTextNode: (text) => new Text(text),
  addEventListener: (type, fn) => (listeners[type] ??= new Set()).add(fn),
  removeEventListener: (type, fn) => listeners[type]?.delete(fn),
  fire: (event) => [...(listeners[event.type] ?? [])].forEach((fn) => fn(event)),
};
const posts = [];
globalThis.fetch = async (url, options) => {
  posts.push({ url, body: JSON.parse(options.body) });
  return { ok: true, status: 200, json: async () => ({}), text: async () => "{}" };
};

const { priorityField, related } = await import("../web/views/parts.js");

const open = (issue) => {
  const field = priorityField(issue);
  const [trigger, menu] = field.children;
  return { field, trigger, menu, items: menu.all().filter((node) => node.tag === "button") };
};

test("the priority tag opens a menu that omits the current priority", () => {
  const { trigger, menu, items } = open({ id: "I-1", state: "building", priority: "low" });
  assert.equal(menu.hidden, true);
  assert.equal(trigger.attrs["aria-expanded"], "false");
  assert.match(trigger.attrs["aria-label"], /Priority: low/);
  assert.match(trigger.textContent, /Low priority/);
  trigger.listeners.click[0]();
  assert.equal(menu.hidden, false);
  assert.equal(trigger.attrs["aria-expanded"], "true");
  assert.deepEqual(items.map((node) => node.textContent), ["Change to Very high priority", "Change to High priority", "Change to Medium priority", "Change to Lowest priority"]);
  assert.equal(document.activeElement, items[0]);
  const chipOf = trigger.all().find((node) => /\bchip\b/.test(node.className));
  assert.ok(chipOf.all().some((node) => node.className === "caret"));
  for (const item of items) {
    assert.ok(!/\bsmall\b/.test(item.className));
    assert.ok(item.all().some((node) => /\bchip\b/.test(node.className)));
  }
});

test("choosing an option sends the priority action and closes the menu", async () => {
  const { trigger, menu, items } = open({ id: "I-2", state: "ready" });
  trigger.listeners.click[0]();
  assert.deepEqual(items.map((node) => node.textContent), ["Change to Very high priority", "Change to High priority", "Change to Low priority", "Change to Lowest priority"]);
  items[2].listeners.click[0]();
  assert.equal(menu.hidden, true);
  await new Promise((done) => setTimeout(done, 10));
  assert.deepEqual(posts.at(-1), { url: "/api/issues/I-2/action", body: { action: "priority", priority: "low" } });
});

test("Escape and a click outside close the menu", () => {
  const { field, trigger, menu } = open({ id: "I-3", state: "ready", priority: "high" });
  trigger.listeners.click[0]();
  document.fire({ type: "keydown", key: "Enter" });
  assert.equal(menu.hidden, false);
  document.fire({ type: "keydown", key: "Escape" });
  assert.equal(menu.hidden, true);
  assert.equal(document.activeElement, trigger);
  trigger.listeners.click[0]();
  document.fire({ type: "click", target: field.children[1] });
  assert.equal(menu.hidden, false);
  document.fire({ type: "click", target: new Element("body") });
  assert.equal(menu.hidden, true);
  assert.equal(listeners.click.size + listeners.keydown.size, 0);
});

test("closed issues keep the plain chip", () => {
  for (const state of ["done", "rejected", "reverted", "split"]) {
    const chip = priorityField({ id: "I-4", state, priority: "high" });
    assert.equal(chip.tag, "span");
    assert.equal(chip.textContent, "High priority");
    assert.equal(chip.all().length, 0);
  }
});

test("each relation is on its own line, only when present", () => {
  const lines = (issue) => related(issue)?.children.map((node) => node.textContent);
  assert.equal(related({ related: { blocks: [] } }), null);
  const other = (id, state = "done") => ({ id, title: `t${id}`, state });
  assert.deepEqual(lines({ related: { parent: other("I-1"), after: other("I-2", "ready"), blocks: [other("I-3"), other("I-4")] } }), [
    "Split from I-1 tI-1", "Depends on I-2 tI-2 Ready to build", "Required by I-3 tI-3, I-4 tI-4",
  ]);
  assert.deepEqual(lines({ related: { blocks: [other("I-3")] } }), ["Required by I-3 tI-3"]);
  const text = related({ related: { after: other("I-2"), blocks: [] }, untrusted: "github" }).textContent;
  assert.match(text, /Depends on I-2/);
  assert.match(text, /untrusted input from github/);
  assert.ok(!/Then |Built after/.test(text));
});
