// The Help page: four sections, client-side search, an empty state, and a
// config summary without secrets. Drawn on a small fake DOM (there is no
// browser in the test suite).

import assert from "node:assert/strict";
import { test } from "node:test";

class FakeNode {}
class Text extends FakeNode {
  constructor(text) { super(); this.text = text; }
  get textContent() { return this.text; }
}
class Element extends FakeNode {
  constructor(tag) { super(); this.tag = tag; this.children = []; this.attrs = {}; this.listeners = {}; this.className = ""; this.value = ""; }
  get textContent() { return this.children.map((child) => child.textContent).join(""); }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = [...nodes]; }
  setAttribute(key, value) { this.attrs[key] = String(value); }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  dispatch(type) { for (const fn of this.listeners[type] ?? []) fn({ type, target: this }); }
  all() { return this.children.flatMap((child) => (child instanceof Element ? [child, ...child.all()] : [])); }
  querySelectorAll() { return []; }
}

const slots = { view: new Element("main") };
globalThis.Node = FakeNode;
globalThis.document = {
  createElement: (tag) => new Element(tag),
  createTextNode: (text) => new Text(text),
  getElementById: (id) => slots[id] ?? null,
};
globalThis.window = { scrollY: 0, scrollTo() {} };
globalThis.location = { hash: "#/help" };

const status = {
  version: "1.2.3", project: "demo", base_branch: "main", isolation: "docker", flows: ".jaiph/factory/flows",
  clone: { path: "/state/clone" }, ledger: "/state/ledger",
  policy: { auto_merge: "low", risk_threshold: 3, auto_merge_max_lines: 200, max_parallel_builds: 2, max_runs_per_day: 80, max_review_fixes: 2, usage_gate: true, sensitive_paths: [] },
  usage: { last: { tiers: { quick: "claude:haiku", deep: null } } },
  // Present in the payload; the page must never show them.
  token: "s3cret-token", worker: { log: ["ANTHROPIC_API_KEY=sk-leak"] },
};
globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify(status) });

const { helpView } = await import("../web/views/help.js");
const { filterSections, helpSections } = await import("../web/views/help-content.js");
const { forgetSignature, hooks, view } = await import("../web/lib/state.js");
hooks.commands = [
  { id: "help", label: "Show shortcuts", keys: "?" },
  { id: "close", label: "Close", keys: "Escape" },
];
hooks.refresh = async () => {};

const render = async () => { forgetSignature(); await helpView(); };
const headings = () => view.all().filter((node) => node.tag === "h2").map((node) => node.textContent);
const search = () => view.all().find((node) => node.tag === "input");
const type = (text) => { search().value = text; search().dispatch("input"); };

test("all four sections render, with Esc among the shortcuts and an empty assistant column", async () => {
  await render();
  assert.deepEqual(headings(), ["Keyboard shortcuts", "Pipeline stages", "Version and config", "FAQ and troubleshooting"]);
  assert.match(view.textContent, /CloseEsc/);
  for (const stage of ["Triage", "Plan review", "Build", "Review", "Land"]) assert.match(view.textContent, new RegExp(stage));
  assert.equal(view.all().filter((node) => node.tag === "details").length, 6);
  const side = view.all().find((node) => node.tag === "aside");
  assert.equal(side.children.length, 0);
});

test("the config summary shows version, project, tiers and limits and no secrets", async () => {
  await render();
  const text = view.textContent;
  for (const shown of ["1.2.3", "demo", "quick: claude haiku", "deep: none", "up to risk 3, at most 200 lines"]) assert.ok(text.includes(shown), shown);
  const config = helpSections(status, [], false, () => "").find((section) => section.id === "config");
  const dump = JSON.stringify(config);
  assert.doesNotMatch(dump, /s3cret|sk-leak|token/i);
  assert.doesNotMatch(text, /s3cret|sk-leak/);
});

test("typing filters sections and entries, and the page keeps the query across a repaint", async () => {
  await render();
  type("dictates");
  assert.deepEqual(headings(), ["FAQ and troubleshooting"]);
  assert.equal(view.all().filter((node) => node.tag === "details").length, 1);
  type("land");
  assert.ok(headings().includes("Pipeline stages"));
  await render();
  assert.equal(search().value, "land", "the query survives a redraw");
  type("");
  assert.equal(headings().length, 4);
});

test("a query with no match shows an empty state that clears the search", async () => {
  await render();
  type("zzzxqy");
  assert.deepEqual(headings(), []);
  assert.match(view.textContent, /Nothing in Help matches "zzzxqy"/);
  const clear = view.all().find((node) => node.tag === "button");
  assert.equal(clear.textContent, "Clear search");
});

test("filterSections matches every word, ignores case, and a title match keeps the section", () => {
  const sections = [{ id: "a", title: "Alpha", entries: [{ title: "One", lines: ["red fish"] }, { title: "Two", lines: ["blue fish"] }] }];
  assert.equal(filterSections(sections, "RED fish")[0].entries.length, 1);
  assert.equal(filterSections(sections, "red blue").length, 0);
  assert.equal(filterSections(sections, "alpha")[0].entries.length, 2);
  assert.equal(filterSections(sections, "  "), sections);
});
