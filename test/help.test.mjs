// The Help page: four sections, client-side search, an empty state, a
// config summary without secrets, and the assistant: asking, thinking, the
// answer and errors. Drawn on a small fake DOM (there is no browser in the
// test suite).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
  policy: { auto_land: "low", min_safety: 8, auto_land_max_lines: 200, max_parallel_builds: 2, max_runs_per_day: 80, max_review_fixes: 2, min_confidence: 7, min_quality: 6, rebuild_below_quality: 4, usage_gate: true, sensitive_paths: [] },
  usage: { last: { tiers: { quick: "claude:haiku", deep: null } } },
  // Present in the payload; the page must never show them.
  token: "s3cret-token", worker: { log: ["ANTHROPIC_API_KEY=sk-leak"] },
  budget: { used: 12, limit: 80, exhausted: false },
};
// The assistant's endpoints answer from `assistant`; everything else is the status.
const assistant = { asked: [], start: null, polls: [] };
const reply = (code, body) => ({ ok: code < 400, status: code, text: async () => JSON.stringify(body) });
globalThis.fetch = async (url, options = {}) => {
  if (url === "/api/assistant") {
    assistant.asked.push(JSON.parse(options.body));
    return assistant.start();
  }
  if (url.startsWith("/api/assistant/")) return assistant.polls.shift();
  return reply(200, status);
};

const { helpView } = await import("../web/views/help.js");
const { filterSections, helpSections } = await import("../web/views/help-content.js");
const { forgetSignature, hooks, view } = await import("../web/lib/state.js");
const { assistantState, wait } = await import("../web/views/assistant.js");
wait.ms = 0;
hooks.commands = [
  { id: "help", label: "Show shortcuts", keys: "?" },
  { id: "close", label: "Close", keys: "Escape" },
];
hooks.refresh = async () => {};

async function waitUntil(check) {
  for (let tries = 0; tries < 100 && !check(); tries += 1) await new Promise((next) => setTimeout(next, 0));
  assert.ok(check(), "timed out");
}
const render = async () => { forgetSignature(); await helpView(); };
const headings = () => view.all().filter((node) => node.tag === "h2" && node.textContent !== "Ask the factory").map((node) => node.textContent);
const search = () => view.all().find((node) => node.tag === "input");
const side = () => view.all().find((node) => node.tag === "aside");
const box = () => side().all().find((node) => node.tag === "textarea");
const askButton = () => side().all().find((node) => node.tag === "button");
const statusLine = () => side().all().find((node) => node.attrs.role === "status");
const type = (text) => { search().value = text; search().dispatch("input"); };

test("all four sections render, with Esc among the shortcuts and the assistant beside them", async () => {
  await render();
  assert.deepEqual(headings(), ["Keyboard shortcuts", "Pipeline stages", "Version and config", "FAQ and troubleshooting"]);
  assert.match(view.textContent, /CloseEsc/);
  const stages = helpSections(status, [], false, () => "").find((section) => section.id === "stages");
  assert.deepEqual(stages.entries.map((entry) => entry.title), ["New", "Triage", "Plan", "Build", "Review", "Integrate", "Done", "Closed"]);
  assert.ok(!stages.entries.some((entry) => entry.title === "Ship"));
  assert.match(stages.entries.find((entry) => entry.title === "Done").lines.join(" "), /Ready to ship/);
  assert.equal(view.all().filter((node) => node.tag === "details").length, 6);
  const side = view.all().find((node) => node.tag === "aside");
  assert.equal(side.children.length, 1);
  assert.match(side.textContent, /Ask the factory/);
  assert.match(side.textContent, /Each question is one agent run: 12 of 80 used in the last 24 hours/);
});

test("the shortcuts list leaves out commands with no keys", () => {
  const commands = [{ id: "new", label: "New issue", keys: "n" }, { id: "theme", label: "Switch to dark mode" }];
  const shortcuts = helpSections(status, commands, false, () => "N").find((section) => section.id === "shortcuts");
  assert.deepEqual(shortcuts.entries.map((entry) => entry.title), ["New issue"]);
});

test("the config summary shows version, project, tiers and limits and no secrets", async () => {
  await render();
  const text = view.textContent;
  for (const shown of ["1.2.3", "demo", "quick: claude haiku", "deep: none", "from safety 8 up, at most 200 lines", "confidence 7 and quality 6 or more land without you; below quality 4, built again"]) assert.ok(text.includes(shown), shown);
  const config = helpSections(status, [], false, () => "").find((section) => section.id === "config");
  const dump = JSON.stringify(config);
  assert.doesNotMatch(dump, /s3cret|sk-leak|token/i);
  assert.doesNotMatch(text, /s3cret|sk-leak/);
});

test("Help shows the effective limits and every overridden key", async () => {
  status.overrides = ["policy.max_agents", "worker_image"];
  forgetSignature();
  try {
    await render();
    assert.match(view.textContent, /from safety 8 up, at most 200 lines/);
    assert.match(view.textContent, /Overridden on this machine/);
    assert.match(view.textContent, /policy\.max_agents, worker_image/);
  } finally {
    delete status.overrides;
  }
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

test("the Help search input has a Search placeholder and accessible name, and typing still filters", async () => {
  await render();
  const input = search();
  assert.equal(input.attrs.placeholder, "Search");
  assert.equal(input.attrs["aria-label"], "Search Help");
  const label = view.all().find((node) => node.tag === "label" && node.children.includes(input));
  assert.ok(label, "the search field has a visible label");
  assert.match(label.textContent, /^Search/);
  type("dictates");
  assert.deepEqual(headings(), ["FAQ and troubleshooting"]);
  type("");
});

test("the shortcuts list is multi-column and still lists every shortcut with its key hint", async () => {
  await render();
  const list = view.all().find((node) => node.tag === "ul" && node.className.split(/\s+/).includes("keys"));
  assert.ok(list, "the shortcuts use the keys list");
  const items = list.children.filter((node) => node.tag === "li");
  assert.equal(items.length, hooks.commands.length);
  for (const command of hooks.commands) {
    const item = items.find((node) => node.textContent.includes(command.label));
    assert.ok(item, command.label);
    assert.ok(item.all().some((child) => child.tag === "kbd" && child.textContent.length > 0), `${command.label} has a key hint`);
  }
  const css = readFileSync(new URL("../web/styles.css", import.meta.url), "utf8");
  assert.match(css, /\.plain-list\.keys \{[^}]*grid-template-columns: repeat\(auto-fill, minmax\(16rem, 1fr\)\)/);
  assert.match(css, /\.plain-list\.keys \{[^}]*list-style: none/);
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

test("asking shows the question and a thinking state, then the answer, and sends the last turns", async () => {
  assistantState.turns = [];
  await render();
  let release;
  assistant.start = () => new Promise((done) => { release = () => done(reply(202, { run_id: "r1" })); });
  assistant.polls = [reply(200, { state: "running" }), reply(200, { state: "done", answer: "**I-0002** waits for you." })];
  box().value = "What needs me?";
  const asking = askButton().dispatch("click");
  await new Promise((next) => setTimeout(next, 0));
  assert.match(side().textContent, /What needs me\?/);
  assert.equal(statusLine().textContent, "Thinking…");
  assert.equal(askButton().disabled, true);
  assert.equal(box().value, "");
  release();
  await waitUntil(() => statusLine().textContent === "");
  assert.match(side().textContent, /I-0002 waits for you\./);
  assert.equal(askButton().disabled, false);
  assert.deepEqual(assistant.asked.at(-1), { question: "What needs me?", history: [] });

  assistant.start = async () => reply(202, { run_id: "r2" });
  assistant.polls = [reply(200, { state: "done", answer: "Yes." })];
  box().value = "And then?";
  askButton().dispatch("click");
  await waitUntil(() => assistantState.turns.length === 2);
  assert.deepEqual(assistant.asked.at(-1).history, [{ question: "What needs me?", answer: "**I-0002** waits for you." }]);
});

test("a refused question shows the server's message and puts the question back", async () => {
  assistantState.turns = [];
  await render();
  assistant.start = async () => reply(409, { error: "Today's agent budget is used up (80 of 80 runs in the last 24 hours). Ask later, or raise the runs per day in Settings." });
  box().value = "Anything stuck?";
  askButton().dispatch("click");
  await waitUntil(() => /budget is used up/.test(statusLine().textContent));
  assert.equal(box().value, "Anything stuck?");
  assert.equal(assistantState.turns.length, 0);
});

test("a failed run shows its error inline", async () => {
  assistantState.turns = [];
  await render();
  assistant.start = async () => reply(202, { run_id: "r3" });
  assistant.polls = [reply(200, { state: "failed", error: "The assistant could not answer: agent exited. Ask again, or read the run's log under Runs." })];
  box().value = "Why?";
  askButton().dispatch("click");
  await waitUntil(() => /could not answer/.test(statusLine().textContent));
  const error = statusLine().all().find((node) => node.className === "field-error");
  assert.ok(error, "the error is shown as an inline error");
  assert.equal(box().value, "Why?");
});
