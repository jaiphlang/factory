// The review write-up: summary, recommendation, two score rows, why it waited, then Patch details.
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
  id: "I-1", title: "Add a thing", state: "review", safety: 6,
  patch: { files: 1, insertions: 2, deletions: 0, check: "passed", base_sha: "abc1234567" },
  review: { status: "approve", summary: "Looks fine.", reason: "Bold reason.", notes: "Small notes." },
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
const hasClass = (node, name) => node.className.split(/\s+/).includes(name);
const rows = (root) => root?.all().filter((node) => hasClass(node, "score-row")) ?? [];
const before = (root, a, b) => {
  const all = root.all();
  const one = all.find((node) => node.textContent === a);
  const two = all.find((node) => node.textContent === b);
  assert.ok(one && two, `${a} and ${b}`);
  assert.ok(all.indexOf(one) < all.indexOf(two), `${a} before ${b}`);
};
const headings = (root) => root.all().filter((node) => node.tag === "h3").map((node) => node.textContent);

test("the merge card shows summary, recommendation, scores, why, then Patch details", async () => {
  await load({ state: "review", ...SCORED });
  const card = rec();
  assert.ok(card);
  before(card, "Bold reason.", "Recommended:");
  before(card, "Patch details", "Looks fine.");
  before(card, "Recommended:", "Confidence:");
  before(card, "Confidence:", "Quality:");
  before(card, "Quality:", "Why it was not merged automatically");
  before(card, "Why it was not merged automatically", "Patch details");
  before(card, "Patch details", "Small notes.");
  const [confidence, quality] = rows(card);
  assert.equal(confidence.querySelector("div").textContent, "Confidence:8/10");
  const note = confidence.all().find((node) => hasClass(node, "score-note"));
  assert.equal(note.tag, "p");
  assert.equal(note.textContent, "Covered by tests.");
  const value = confidence.all().find((node) => hasClass(node, "score-value"));
  assert.ok(hasClass(value, "s-8"), "coloured like the tag");
  assert.equal(quality.textContent, "Quality:not scored");
  assert.equal(confidence.all().some((node) => node.tag === "li" && node.parent.parent === confidence), true);
  assert.equal(card.all().some((node) => node.tag === "li" && /^(Confidence|Quality)/.test(node.textContent)), false);
  assert.equal(headings(view).includes("Scores"), false);
  assert.equal(rows(patch()).length, 0);
});

test("outside review the Patch panel uses the same score rows and order", async () => {
  await load({ state: "approved", commit: "deadbeef1234", ...SCORED });
  assert.equal(rec(), undefined);
  const panel = patch();
  before(panel, "Bold reason.", "Confidence:");
  before(panel, "Patch details", "Looks fine.");
  before(panel, "Quality:", "Patch details");
  before(panel, "Patch details", "Small notes.");
  assert.equal(rows(panel).length, 2);
});

test("an assumption is a nested bullet under the Confidence row", async () => {
  await load({ state: "review", ...SCORED });
  const nested = rows(rec())[0].querySelector("ul").querySelector("li");
  assert.equal(nested.textContent, "The line goes at the end.");
});

test("a score without a note shows just the label and score", async () => {
  await load({ state: "review", confidence: { score: 6, note: "" }, quality: { score: 9 } });
  const [confidence, quality] = rows(rec());
  assert.equal(confidence.textContent, "Confidence:6/10");
  assert.equal(quality.textContent, "Quality:9/10");
});

test("no score rows when there are no scores", async () => {
  await load({ state: "review", confidence: null, quality: null });
  assert.ok(rec().textContent.includes("Looks fine."));
  assert.ok(rec().textContent.includes("Small notes."));
  assert.equal(rows(view).length, 0);
  await load({ state: "approved", commit: "deadbeef1234", confidence: null, quality: null });
  assert.ok(patch().textContent.includes("Looks fine."));
  assert.equal(rows(patch()).length, 0);
});
