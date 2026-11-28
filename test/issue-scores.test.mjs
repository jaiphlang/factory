// Scores sit in the reviewer's write-up: summary, then Scores, then the rest.
// Drawn by the real issue view on a small fake DOM with the API stubbed.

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
    this.tag = tag; this.children = []; this.attrs = {}; this.listeners = {}; this.parent = null; this.value = ""; this.className = ""; this.hidden = false; this.disabled = false; this.checked = false;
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

const SCORED = {
  confidence: { score: 8, note: "Covered by tests.", assumptions: ["The line goes at the end."] },
  quality: { score: null, note: "" },
};
const issue = {
  id: "I-1", title: "Add a thing", state: "review", risk: 5,
  patch: { files: 1, insertions: 2, deletions: 0, check: "passed", base_sha: "abc1234567" },
  review: { status: "approve", summary: "Looks fine.", notes: "Small notes." },
  merge: { reasons: ["Medium risk"] }, base_branch: "main", type: "change", kind: "feature",
  tier: "deep", effort: "high", source: "human",
  created_at: "2026-01-01T00:00:00Z", history: [], thread: [], runs: [], body: "Please.", related: { blocks: [] },
  ...SCORED,
};
globalThis.fetch = async (url) => {
  const body = url === "/api/issues/I-1" ? issue
    : url === "/api/status" ? { needs_you: [], setup: [], usage: { state: "ok" }, budget: {}, clone: {}, paused: false, policy: { min_confidence: 7, min_quality: 7, rebuild_below_quality: 5 } }
    : {};
  return { ok: true, status: 200, text: async () => JSON.stringify(body) };
};

const { issueView } = await import("../web/views/issue.js");
const { view, forgetSignature } = await import("../web/lib/state.js");

const tick = () => new Promise((done) => setTimeout(done, 5));
const load = async (extra = {}) => {
  Object.assign(issue, extra);
  forgetSignature();
  view.replaceChildren();
  await issueView("I-1");
  await tick();
};
const rec = () => view.all().find((node) => node.className.split(/\s+/).includes("rec"));
const patch = () => view.all().filter((node) => node.tag === "section" && node.className.split(/\s+/).includes("panel") && /file\(s\)/.test(node.textContent)).at(-1);
const scores = (root) => root?.all().find((node) => node.className.split(/\s+/).includes("scores"));
const bullets = (root) => scores(root)?.querySelector("ul").children.filter((node) => node.tag === "li") ?? [];
const before = (root, a, b) => {
  const all = root.all();
  const one = all.find((node) => node.textContent === a);
  const two = all.find((node) => node.textContent === b);
  assert.ok(one && two, `${a} and ${b}`);
  assert.ok(all.indexOf(one) < all.indexOf(two), `${a} before ${b}`);
};

test("the merge card shows summary, then Scores, then the rest", async () => {
  await load({ state: "review", ...SCORED });
  const card = rec();
  assert.ok(card);
  before(card, "Looks fine.", "Scores");
  before(card, "Scores", "Small notes.");
  const block = scores(card);
  assert.equal(block.querySelector("h3").textContent, "Scores");
  const items = bullets(card);
  assert.equal(items[0].children[0].textContent, "Confidence: 8/10 - Covered by tests.");
  assert.equal(items[1].textContent, "Quality: not scored");
  assert.equal(view.all().some((node) => node.tag === "h2" && node.textContent === "Scores"), false);
  assert.equal(scores(patch()), undefined);
});

test("outside review the Patch panel uses the same order", async () => {
  await load({ state: "approved", commit: "deadbeef1234", ...SCORED });
  assert.equal(rec(), undefined);
  const panel = patch();
  before(panel, "Looks fine.", "Scores");
  before(panel, "Scores", "Small notes.");
  const items = bullets(panel);
  assert.equal(items[0].children[0].textContent, "Confidence: 8/10 - Covered by tests.");
  assert.equal(items[1].textContent, "Quality: not scored");
  assert.equal(view.all().some((node) => node.tag === "h2" && node.textContent === "Scores"), false);
});

test("an assumption is a nested bullet under confidence", async () => {
  await load({ state: "review", ...SCORED });
  const nested = scores(rec()).querySelector("ul").querySelector("ul").querySelector("li");
  assert.equal(nested.textContent, "The line goes at the end.");
});

test("no Scores block when there are no scores", async () => {
  await load({ state: "review", confidence: null, quality: null });
  assert.ok(rec().textContent.includes("Looks fine."));
  assert.ok(rec().textContent.includes("Small notes."));
  assert.equal(scores(view), undefined);
  assert.equal(view.all().some((node) => node.tag === "h3" && node.textContent === "Scores"), false);
  await load({ state: "approved", commit: "deadbeef1234", confidence: null, quality: null });
  assert.ok(patch().textContent.includes("Looks fine."));
  assert.equal(scores(patch()), undefined);
});
