// The attention card on a failed issue, drawn by the real issue view on a
// small fake DOM (there is no browser in the test suite) with the API stubbed.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

class FakeNode {}
class Text extends FakeNode {
  constructor(text) { super(); this.text = text; this.parent = null; }
  get textContent() { return this.text; }
}
class Element extends FakeNode {
  constructor(tag) {
    super();
    this.tag = tag; this.children = []; this.attrs = {}; this.listeners = {}; this.parent = null; this.value = ""; this.className = ""; this.hidden = false; this.disabled = false;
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
  id: "I-1", title: "Add a thing", state: "attention", failed_from: "ready", error: "the build failed",
  safety: 6, type: "change", kind: "feature", tier: "deep", effort: "high", source: "human",
  created_at: "2026-01-01T00:00:00Z", history: [], thread: [], runs: [], body: "Please.", related: { blocks: [] },
};
let pausedNow = false;
globalThis.fetch = async (url) => {
  const body = url === "/api/issues/I-1" ? issue
    : url === "/api/status" ? { needs_you: [], setup: [], usage: { state: "ok" }, budget: {}, clone: {}, paused: pausedNow, policy: {} }
    : {};
  return { ok: true, status: 200, text: async () => JSON.stringify(body) };
};

const { issueView } = await import("../web/views/issue.js");
const { hooks, view } = await import("../web/lib/state.js");
const { forgetSignature } = await import("../web/lib/state.js");

hooks.commands = [
  { id: "issue-reject", keys: ["a", "r"] },
];

const tick = () => new Promise((done) => setTimeout(done, 5));
const load = async () => { forgetSignature(); view.replaceChildren(); await issueView("I-1"); await tick(); };
const hint = (node) => node.children.find((child) => child.tag === "kbd" && child.className === "key-hint");

test("a failed build's Retry, Reject issue, and Retry on clean base share a size", async () => {
  await load();
  const retry = view.querySelector('[data-cmd="retry"]');
  const reject = view.querySelector('[data-cmd="reject"]');
  const fresh = view.all().find((node) => node.tag === "button" && node.textContent === "Retry on clean base");
  assert.ok(retry && reject && fresh);
  assert.equal(retry.parent, reject.parent);
  assert.equal(retry.parent, fresh.parent);
  for (const node of [retry, reject, fresh]) assert.ok(!node.classList.contains("small"), `${node.textContent} is not small`);
  assert.equal(hint(retry), undefined);
  assert.equal(hint(reject)?.textContent, "a r");
});

test("button shortcut chips cannot outgrow the button label", () => {
  const css = readFileSync(new URL("../web/styles.css", import.meta.url), "utf8");
  const rule = css.match(/button \.key-hint,\n\.button \.key-hint \{[^}]+\}/)?.[0];
  assert.ok(rule, "button .key-hint has a rule");
  assert.match(rule, /border:\s*0;/);
  assert.match(rule, /padding:\s*var\(--space-4\) var\(--space-8\);/);
  assert.match(rule, /line-height:\s*1;/);
  assert.match(rule, /letter-spacing:\s*0\.12em;/);
  const off = css.match(/button \.key-hint\.off,\n\.button \.key-hint\.off \{[^}]+\}/)?.[0];
  assert.ok(off, "button .key-hint.off has a rule");
  assert.match(off, /text-decoration:\s*line-through;/);
});

test("on the issue page the notices come before the issue header", async () => {
  pausedNow = true;
  try { await load(); } finally { pausedNow = false; }
  const kids = view.children.filter((node) => node instanceof Element);
  assert.match(kids[0].textContent, /The factory is paused/, "the notice is first on the page");
  const head = kids.findIndex((node) => node.className === "head");
  assert.ok(head > 0, "the issue header follows the notices");
});
