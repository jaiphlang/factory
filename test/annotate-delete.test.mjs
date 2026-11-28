// The comment box's Delete link, on a small fake DOM: it counts down 5 s,
// a click cancels, expiry removes the comment, and a countdown whose box has
// left the page deletes nothing.

import assert from "node:assert/strict";
import { test } from "node:test";

class Node_ {
  constructor() { this.parentNode = null; this.childNodes = []; }
  get isConnected() { let n = this; while (n.parentNode) n = n.parentNode; return n === page; }
}
class Text extends Node_ {
  constructor(text) { super(); this.nodeType = 3; this.text = text; }
  get textContent() { return this.text; }
  set textContent(text) { this.text = text; }
  splitText(at) {
    const rest = new Text(this.text.slice(at));
    this.text = this.text.slice(0, at);
    const list = this.parentNode.childNodes;
    list.splice(list.indexOf(this) + 1, 0, rest);
    rest.parentNode = this.parentNode;
    return rest;
  }
}
class Element extends Node_ {
  constructor(tag) {
    super();
    this.nodeType = 1; this.tagName = tag.toUpperCase(); this.attrs = {}; this.listeners = {}; this.className = ""; this.value = ""; this.hidden = false;
  }
  get textContent() { return this.childNodes.map((c) => c.textContent).join(""); }
  set textContent(text) { this.replaceChildren(new Text(text)); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  addEventListener(type, fn) { this.listeners[type] = fn; }
  append(...kids) { for (const k of kids) this.appendChild(k); }
  appendChild(k) { k.parentNode?.childNodes.splice(k.parentNode.childNodes.indexOf(k), 1); k.parentNode = this; this.childNodes.push(k); return k; }
  insertBefore(k, ref) {
    k.parentNode?.childNodes.splice(k.parentNode.childNodes.indexOf(k), 1);
    k.parentNode = this;
    this.childNodes.splice(this.childNodes.indexOf(ref), 0, k);
    return k;
  }
  replaceChildren(...kids) { for (const c of this.childNodes) c.parentNode = null; this.childNodes = []; this.append(...kids); }
  querySelector(sel) {
    const [, name, value] = /\[([\w-]+)="([^"]*)"\]/.exec(sel);
    for (const c of this.childNodes) {
      if (c.nodeType !== 1) continue;
      if (c.attrs[name] === value) return c;
      const hit = c.querySelector(sel);
      if (hit) return hit;
    }
    return null;
  }
  click() { this.listeners.click?.({ currentTarget: this }); }
}
const page = new Element("body");
globalThis.Node = Node_;
let selection = null;
const handlers = {};
globalThis.document = {
  createElement: (tag) => new Element(tag),
  createTextNode: (text) => new Text(text),
  addEventListener: (type, fn) => { handlers[type] = fn; },
  activeElement: null,
  getSelection: () => selection,
};

const { annotatedPlan } = await import("../web/views/annotate.js");

function firstText(node) {
  for (const child of node.childNodes) {
    const hit = child.nodeType === 3 ? child : firstText(child);
    if (hit) return hit;
  }
  return null;
}

// A plan on the page with a closed comment on "Ship" in "Ship it.".
function planWithComment(id) {
  const plan = annotatedPlan(id);
  page.replaceChildren(plan.render("Ship it."));
  const text = firstText(plan.node);
  selection = { isCollapsed: false, rangeCount: 1, removeAllRanges() {}, getRangeAt: () => ({ startContainer: text, startOffset: 0, endContainer: text, endOffset: 4 }) };
  handlers.mouseup({ type: "mouseup", target: text });
  const field = plan.node.querySelector('[data-anno="n1-input"]');
  field.value = "ship what?";
  field.listeners.input();
  field.listeners.keydown({ key: "Escape" });
  return plan;
}
const deleteLink = (plan) => plan.node.querySelector('[data-anno="n1-delete"]');

test("Delete counts down, a click cancels, and the comment stays", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const plan = planWithComment("a");
  assert.equal(deleteLink(plan).textContent, "Delete");
  deleteLink(plan).click();
  assert.equal(deleteLink(plan).textContent, "Deleting in 5 s, click to cancel");
  t.mock.timers.tick(2000);
  assert.equal(deleteLink(plan).textContent, "Deleting in 3 s, click to cancel");
  deleteLink(plan).click();
  assert.equal(deleteLink(plan).textContent, "Delete");
  t.mock.timers.tick(10000);
  assert.equal(plan.annotations().length, 1);
});

test("after 5 s the comment is deleted", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const plan = planWithComment("b");
  deleteLink(plan).click();
  t.mock.timers.tick(4000);
  assert.equal(plan.annotations().length, 1);
  t.mock.timers.tick(1000);
  assert.equal(plan.annotations().length, 0);
  assert.equal(deleteLink(plan), null);
});

test("a rebuilt plan keeps one countdown, and a box that left the page deletes nothing", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const old = planWithComment("c");
  deleteLink(old).click();
  t.mock.timers.tick(2000);
  const next = annotatedPlan("c");
  page.replaceChildren(next.render("Ship it."));
  assert.equal(deleteLink(next).textContent, "Deleting in 3 s, click to cancel");
  t.mock.timers.tick(1000);
  assert.equal(deleteLink(next).textContent, "Deleting in 2 s, click to cancel");
  page.replaceChildren();
  t.mock.timers.tick(5000);
  assert.equal(next.annotations().length, 1);
});
