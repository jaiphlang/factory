// Floor bottom tabs: Usage, Run stats, End to end stats. The choice is
// kept in this browser. Inactive titles are grey and smaller than the heading.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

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

const slots = { view: new Element("main"), toast: new Element("div"), "page-error": new Element("div") };
globalThis.Node = FakeNode;
globalThis.document = {
  documentElement: new Element("html"),
  createElement: (tag) => new Element(tag),
  createElementNS: (ns, tag) => new Element(tag),
  createTextNode: (text) => new Text(text),
  getElementById: (id) => slots[id] ?? null,
  activeElement: null,
};
globalThis.window = { scrollY: 0, scrollTo() {} };
globalThis.location = { hash: "#/" };
const stored = {};
globalThis.localStorage = {
  getItem: (key) => stored[key] ?? null,
  setItem: (key, value) => { stored[key] = String(value); },
};

const status = {
  counts: {}, needs_you: [], in_flight: [],
  policy: { max_parallel_builds: 1, risk_threshold: 5, auto_merge: "low", auto_merge_max_lines: 200, usage_gate: true, max_review_fixes: 2, max_runs_per_day: 512 },
  budget: { used: 53, limit: 512, exhausted: false },
  usage: {
    enabled: true, state: "ok",
    last: {
      at: new Date().toISOString(),
      tiers: { deep: "cursor:grok-4.7" },
      why: "Claude is at 98% (limit 90%)",
      readings: { claude: { session: 8, week: 98 }, cursor: { ok: true } },
    },
  },
  clone: { workspace: "/repo", path: "/clone", ahead: 0 },
  base_branch: "main", paused: false, setup: [], last_error: null,
  isolation: "docker", worker_image: "jaiph-factory/worker:latest",
  worker_image_saved: "", worker_image_next: "jaiph-factory/worker:latest",
  restartable: true, demo: true, agent: { ok: true, at: new Date().toISOString() },
  check: "npm test", context: [], ledger: "/ledger", drop_folder: "/drop",
  config_file: "/config", project: "demo",
};
const stats = {
  hours: 24,
  runs: [{ stage: "build", n: 2, min: 10, q1: 10, median: 12, q3: 14, max: 14, failed: 1, interrupted: 0, cancelled: 0 }],
  e2e: {
    landed: 2,
    buckets: [1, 0, 0, 0, 1, 0],
    rows: [
      { key: "filed", n: 2, min: 30, q1: 30, median: 40, q3: 50, max: 50 },
      { key: "queued", n: 2, min: 60, q1: 60, median: 90, q3: 120, max: 120 },
    ],
  },
};

globalThis.fetch = async (url) => {
  const body = url === "/api/issues" ? { issues: [] }
    : url === "/api/activity" ? { events: [] }
    : url === "/api/status" ? status
    : url.startsWith("/api/stats") ? stats
    : {};
  return { ok: true, status: 200, text: async () => JSON.stringify(body) };
};

const { floorView } = await import("../web/views/floor.js");
const { settingsView } = await import("../web/views/settings.js");
const { forgetSignature, hooks, view } = await import("../web/lib/state.js");

const rows = (node) => node.querySelectorAll("dt").map((dt) => [dt.textContent, dt.nextElementSibling.textContent]);
const heading = () => view.querySelectorAll("h2").find((node) => ["Usage", "Run stats", "End to end stats"].includes(node.textContent));
const tabButtons = () => view.querySelectorAll("button").filter((button) => ["Usage", "Run stats", "End to end stats"].includes(button.textContent));
const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../web/styles.css"), "utf8");

test("Floor Usage tab keeps Agent runs, Capacity and Usage", async () => {
  forgetSignature();
  await floorView();
  assert.equal(heading().textContent, "Usage");
  assert.deepEqual(rows(view).map(([label]) => label).filter((l) => ["Agent runs", "Capacity", "Usage"].includes(l)), ["Agent runs", "Capacity", "Usage"]);
  assert.match(view.textContent, /53 of 512 in the last 24 hours/);
});

test("switching tabs shows Run stats and End to end stats, and restores the saved tab", async () => {
  delete stored["jaiph-floor-stats"];
  let pending;
  const previous = hooks.refresh;
  hooks.refresh = () => { pending = floorView(); };
  forgetSignature();
  await floorView();
  assert.equal(heading().textContent, "Usage");
  const run = tabButtons().find((button) => button.textContent === "Run stats");
  run.dispatchEvent({ type: "click" });
  await pending;
  assert.equal(stored["jaiph-floor-stats"], "runs");
  assert.equal(heading().textContent, "Run stats");
  assert.match(view.textContent, /Build/);
  assert.match(view.textContent, /1 failed/);
  assert.match(view.textContent, /Yellow is above twice this stage's median/);
  const e2e = tabButtons().find((button) => button.textContent === "End to end stats");
  e2e.dispatchEvent({ type: "click" });
  await pending;
  assert.equal(heading().textContent, "End to end stats");
  assert.match(view.textContent, /2 landed in the last 24h \(0\.1 per hour\)/);
  assert.match(view.textContent, /Filed to landed/);
  hooks.refresh = previous;
  forgetSignature();
  await floorView();
  assert.equal(heading().textContent, "End to end stats");
});

test("an inactive title is grey and smaller than the active heading", async () => {
  delete stored["jaiph-floor-stats"];
  forgetSignature();
  await floorView();
  const active = view.querySelectorAll("h2").find((node) => node.textContent === "Usage");
  const inactive = tabButtons().find((button) => button.textContent === "Run stats");
  assert.ok(active);
  assert.equal(inactive.tag, "button");
  assert.ok(inactive.classList.contains("muted"));
  assert.ok(inactive.classList.contains("stats-tab"));
  const buttonSize = Number(/button\.stats-tab \{[^}]*font-size: (\d+)px/s.exec(css)[1]);
  const headingSize = Number(/^h2 \{\n  font-size: (\d+)px;/m.exec(css)[1]);
  assert.ok(buttonSize < headingSize, `${buttonSize}px should be smaller than the heading ${headingSize}px`);
  assert.match(css, /button\.stats-tab \{[^}]*color: var\(--muted\)/s);
  assert.doesNotMatch(css, /\.stats-tabs button\[aria-selected/);
});

test("Settings keeps today's Usage panel and has no stats tabs", async () => {
  forgetSignature();
  await settingsView();
  assert.deepEqual(rows(view).map(([label]) => label).filter((l) => ["Agent runs", "Capacity", "Usage"].includes(l)), ["Agent runs", "Capacity", "Usage"]);
  assert.equal(tabButtons().length, 0);
  assert.ok(view.querySelectorAll("h2").some((node) => node.textContent === "Usage"));
  assert.doesNotMatch(view.textContent, /Run stats/);
  assert.doesNotMatch(view.textContent, /End to end stats/);
});
