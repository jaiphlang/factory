// Running steps and runs show live elapsed time from a fake clock, without
// redrawing; the timer stops when the view is replaced.

import assert from "node:assert/strict";
import { after, test } from "node:test";

class FakeNode {}
class Text extends FakeNode {
  constructor(text) { super(); this.text = text; this.parent = null; }
  get textContent() { return this.text; }
}
class Element extends FakeNode {
  constructor(tag) {
    super();
    this.tag = tag; this.children = []; this.attrs = {}; this.listeners = {}; this.parent = null; this.value = ""; this.className = ""; this.hidden = false;
    this.style = { setProperty() {} };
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
  getAttribute(key) { return this.attrs[key] ?? null; }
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

const START = "2026-01-01T00:00:00.000Z";
const KEY = "2026-01-01~00-00-00-factory.jh";
let now = Date.parse(START) + 1500;
const realNow = Date.now;
Date.now = () => now;

const intervals = [];
const realSetInterval = globalThis.setInterval;
const realClearInterval = globalThis.clearInterval;
globalThis.setInterval = (fn, ms) => {
  const id = { fn, ms };
  intervals.push(id);
  return id;
};
globalThis.clearInterval = (id) => {
  const at = intervals.indexOf(id);
  if (at >= 0) intervals.splice(at, 1);
};

const slots = { view: new Element("main"), toast: new Element("div"), "page-error": new Element("div") };
const listeners = {};
globalThis.Node = FakeNode;
globalThis.document = {
  hidden: false,
  visibilityState: "visible",
  createElement: (tag) => new Element(tag),
  createElementNS: (ns, tag) => new Element(tag),
  createTextNode: (text) => new Text(text),
  getElementById: (id) => slots[id] ?? null,
  activeElement: null,
  addEventListener: (type, fn) => { (listeners[type] ??= []).push(fn); },
  removeEventListener: (type, fn) => { listeners[type] = (listeners[type] ?? []).filter((item) => item !== fn); },
};
globalThis.window = { scrollY: 0, scrollTo() {} };
globalThis.location = { hash: "#/" };
globalThis.localStorage = { getItem: () => null, setItem() {} };

const status = {
  counts: {}, needs_you: [], paused: false, setup: [], last_error: null,
  in_flight: [{ def: "build", issue: "I-0001", title: "Add a banner", key: KEY, run_id: "r1", started_at: START }],
  policy: { max_parallel_builds: 1, risk_threshold: 5, auto_merge: "low", auto_merge_max_lines: 200, usage_gate: true, max_review_fixes: 2, max_runs_per_day: 80 },
  budget: { used: 0, limit: 80, exhausted: false },
  usage: { enabled: false, state: "ok" },
  clone: { workspace: "/repo", path: "/clone", ahead: 0 },
  base_branch: "main",
};
const issue = {
  id: "I-0001", title: "Add a banner", state: "building", cancellable: true,
  risk: 5, type: "change", kind: "feature", tier: "deep", effort: "high", source: "human",
  created_at: START, history: [], thread: [], body: "Please.", related: { blocks: [] },
  runs: [{ run_id: "r1", def: "build", status: "running", started_at: START, key: KEY,
    summary: { started_at: START, ended_at: null, status: "running", steps: 2, prompts: 1, failed_steps: 0 } }],
};
const runDetail = {
  key: KEY, run_id: "r1", def: "build", source: "factory.jh", started_at: START, ended_at: null,
  status: "running", steps: [
    { seq: 1, depth: 0, kind: "script", name: "setup", status: 0, elapsed_ms: 22, started_at: START, ended_at: START, params: [] },
    { seq: 2, depth: 0, kind: "prompt", name: "claude", status: null, elapsed_ms: null, started_at: START, params: [], backend: "claude", model: "" },
  ],
  artifacts: [], timeline: [], cancellable: true, graphable: false, issue: "I-0001",
};

globalThis.fetch = async (url) => {
  const body = url === "/api/issues" ? { issues: [] }
    : url === "/api/issues/I-0001" ? issue
    : url === "/api/activity" ? { events: [] }
    : url === "/api/status" ? status
    : url === "/api/runs?limit=100" ? { runs: [{ ...runDetail, steps: 2 }], total: 1 }
    : url === `/api/runs/${encodeURIComponent(KEY)}` ? runDetail
    : {};
  return { ok: true, status: 200, text: async () => JSON.stringify(body) };
};

const { took } = await import("../web/lib/format.js");
const { stopLive } = await import("../web/lib/time.js");
const { floorView } = await import("../web/views/floor.js");
const { issueView } = await import("../web/views/issue.js");
const { runView, runsView } = await import("../web/views/runs.js");
const { forgetSignature, view } = await import("../web/lib/state.js");

after(() => {
  stopLive();
  Date.now = realNow;
  globalThis.setInterval = realSetInterval;
  globalThis.clearInterval = realClearInterval;
});

function fire() { for (const id of [...intervals]) id.fn(); }
function tookOf(name) {
  const row = view.all().find((node) => node.className === "name" && node.textContent.startsWith(name));
  return row?.parent.querySelectorAll("span").find((node) => node.className === "took") ?? null;
}

test("took names hours once a duration passes 60 minutes", () => {
  assert.equal(took(22), "22ms");
  assert.equal(took(1500), "1.5s");
  assert.equal(took(90_000), "1m 30s");
  assert.equal(took(3_600_000), "1h 0m");
  assert.equal(took(5_400_000), "1h 30m");
  assert.equal(took(NaN), "");
});

test("a running step shows elapsed time that advances; a finished step keeps its duration", async () => {
  now = Date.parse(START) + 1500;
  forgetSignature();
  await runView(KEY);
  const running = tookOf("claude");
  const finished = tookOf("setup");
  assert.equal(finished.textContent, "22ms");
  assert.equal(running.textContent, "1.5s");
  const node = running.querySelector("time");
  now = Date.parse(START) + 2500;
  fire();
  assert.equal(running.textContent, "2.5s");
  assert.equal(finished.textContent, "22ms");
  assert.equal(running.querySelector("time"), node);
});

test("clock skew never shows a negative duration", async () => {
  now = Date.parse(START) - 5000;
  forgetSignature();
  await runView(KEY);
  assert.equal(tookOf("claude").textContent, "0ms");
  assert.doesNotMatch(tookOf("claude").textContent, /-/);
});

test("a running step with no start time shows nothing, not NaN", async () => {
  runDetail.steps[1].started_at = null;
  now = Date.parse(START) + 1500;
  forgetSignature();
  await runView(KEY);
  const running = tookOf("claude");
  assert.equal(running.textContent, "");
  assert.doesNotMatch(running.textContent, /NaN/);
  runDetail.steps[1].started_at = START;
});

test("the Floor Running now row and the issue working box show live time", async () => {
  status.in_flight = [{ def: "build", issue: "I-0001", title: "Add a banner", key: KEY, run_id: "r1", started_at: START }];
  now = Date.parse(START) + 10_000;
  forgetSignature();
  await floorView();
  const heading = view.querySelectorAll("h2").find((node) => node.textContent.startsWith("Running now"));
  const row = heading.parent.children.find((node) => node.className === "list");
  assert.match(row.textContent, /started just now/);
  now = Date.parse(START) + 60_000;
  fire();
  assert.match(row.textContent, /started 1m ago/);
  assert.doesNotMatch(row.textContent, /just now/);

  forgetSignature();
  await issueView("I-0001");
  const panel = view.all().find((node) => node.tag === "section" && node.textContent.includes("An agent is working on this."));
  assert.match(panel.textContent, /started 1m ago/);
  const stamp = panel.querySelector("[data-live]");
  now = Date.parse(START) + 120_000;
  fire();
  assert.equal(stamp.textContent, "2m ago");
  assert.match(view.textContent, /2m 0s/);
});

test("the timer stops after navigating away", async () => {
  now = Date.parse(START) + 1500;
  forgetSignature();
  await runView(KEY);
  assert.equal(intervals.length, 1);
  const saved = status.in_flight;
  status.in_flight = [];
  forgetSignature();
  await floorView();
  assert.equal(intervals.length, 0);
  assert.equal(view.querySelector("[data-live]"), null);
  status.in_flight = saved;
});

test("the Runs list shows live time for a run that has not ended", async () => {
  now = Date.parse(START) + 1500;
  forgetSignature();
  await runsView();
  const live = view.querySelector("[data-live]");
  assert.equal(live.textContent, "1.5s");
});
