// Tab groups: roles, selected state, aria-controls naming the panel that changes,
// and the keys (arrows move focus; Enter or Space activates).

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
    this.style = { setProperty() {} };
  }
  get classList() { return { contains: (name) => this.className.split(/\s+/).includes(name), add() {}, remove() {} }; }
  get dataset() { return { keep: this.attrs["data-keep"] }; }
  click() { this.dispatchEvent({ type: "click", target: this, currentTarget: this, preventDefault() {} }); }
  focus() { document.activeElement = this; }
  get id() { return this.attrs.id ?? ""; }
  get textContent() { return this.children.map((child) => child.textContent).join(""); }
  set textContent(text) { this.children = []; this.append(new Text(text)); }
  get nextElementSibling() {
    const list = this.parent?.children.filter((child) => child instanceof Element) ?? [];
    return list[list.indexOf(this) + 1] ?? null;
  }
  append(...nodes) { for (let node of nodes) { if (typeof node === "string") node = new Text(node); node.parent = this; this.children.push(node); } }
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
  createDocumentFragment: () => new Element("fragment"),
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
      readings: { claude: { logged_in: true, quota: { session: 8, week: 98 } }, cursor: { logged_in: true, quota: {} } },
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
  runs: [
    { stage: "build", n: 2, min: 10, q1: 10, median: 12, q3: 14, max: 14, failed: 1, interrupted: 0, cancelled: 0 },
    { stage: "check", n: 4, min: 1, q1: 2, median: 4, q3: 10, max: 30, failed: 0, interrupted: 1, cancelled: 0 },
  ],
  e2e: {
    landed: 2,
    buckets: [1, 0, 0, 0, 1, 0],
    rows: [
      { key: "filed", n: 2, min: 30, q1: 30, median: 40, q3: 50, max: 50 },
      { key: "queued", n: 2, min: 60, q1: 60, median: 90, q3: 120, max: 120 },
    ],
  },
};

let checkProblems = [];
globalThis.fetch = async (url) => {
  const body = url === "/api/issues" ? { issues: [] }
    : url === "/api/activity" ? { events: [] }
    : url === "/api/status" ? status
    : url.startsWith("/api/stats") ? stats
    : url === "/api/files/check" ? { diagnostics: checkProblems }
    : url === "/api/files" ? { files: [], head: "h", drift: [], flows: ".jaiph" }
    : url.startsWith("/api/files?") ? { content: "export def build(id) {\n}\n" }
    : {};
  return { ok: true, status: 200, text: async () => JSON.stringify(body) };
};

const { floorView } = await import("../web/views/floor.js");
const { issuesView } = await import("../web/views/issues.js");
const { flowsView } = await import("../web/views/flows.js");
const { forgetSignature, hooks, view } = await import("../web/lib/state.js");

const tablist = () => view.querySelectorAll("div").find((node) => node.attrs.role === "tablist");
const tabs = () => tablist().querySelectorAll('[role="tab"]');
const press = (target, key) => {
  const event = { type: "keydown", key, target, currentTarget: tablist(), prevented: false, preventDefault() { this.prevented = true; } };
  tablist().listeners.keydown[0](event);
  return event;
};
const panelOf = (tab) => view.querySelectorAll("div").find((node) => node.attrs.id === tab.attrs["aria-controls"]);

for (const [name, show] of [["Issues", () => issuesView()], ["Flows", () => flowsView()]]) {
  test(`the ${name} tabs have roles and aria-controls names the panel that changes`, async () => {
    forgetSignature();
    await show();
    const list = tabs();
    assert.ok(list.length >= 2);
    assert.equal(list.filter((tab) => tab.attrs["aria-selected"] === "true").length, 1);
    for (const tab of list) {
      assert.equal(tab.attrs.tabindex, tab.attrs["aria-selected"] === "true" ? "0" : "-1");
      const panel = panelOf(tab);
      assert.ok(panel, "aria-controls resolves");
      assert.equal(panel.attrs.role, "tabpanel");
      assert.ok(!panel.all().includes(tablist()), "the panel does not hold the tablist");
    }
  });
}

test("the Floor stats tabs are a tablist: roles, selected state, arrows move focus, Enter or Space activates", async () => {
  delete stored["jaiph-floor-stats"];
  let pending;
  const previous = hooks.refresh;
  hooks.refresh = () => { pending = floorView(); };
  forgetSignature();
  await floorView();
  const list = tabs();
  assert.deepEqual(list.map((tab) => tab.textContent), ["Usage", "Run stats", "End to end stats"]);
  assert.deepEqual(list.map((tab) => tab.attrs["aria-selected"]), ["true", "false", "false"]);
  assert.deepEqual(list.map((tab) => tab.attrs.tabindex), ["0", "-1", "-1"]);
  assert.ok(panelOf(list[0]));

  assert.ok(press(list[0], "ArrowRight").prevented);
  assert.equal(document.activeElement, list[1]);
  assert.equal(stored["jaiph-floor-stats"], undefined, "arrows do not activate");
  press(list[1], "ArrowLeft");
  assert.equal(document.activeElement, list[0]);
  press(list[0], "ArrowLeft");
  assert.equal(document.activeElement, list[2], "wraps to the last tab");

  press(list[1], "Enter");
  await pending;
  assert.equal(stored["jaiph-floor-stats"], "runs");
  assert.equal(tabs()[1].attrs["aria-selected"], "true");
  press(tabs()[2], " ");
  await pending;
  assert.equal(stored["jaiph-floor-stats"], "e2e");
  hooks.refresh = previous;
});

test("the Workflows header shows Saved with Compiles, and a red chip when the draft does not compile", async () => {
  const { ui } = await import("../web/lib/state.js");
  const header = () => view.querySelectorAll("span").find((node) => node.attrs.id === "file-state");
  const chips = () => header().all().filter((node) => node.className.includes("chip")).map((node) => [node.textContent, node.className]);
  const save = () => view.all().find((node) => node.attrs.id === "save-file");
  const problems = () => view.querySelectorAll("ul").filter((node) => node.className === "problems");
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

  checkProblems = [];
  ui.flow.path = "";
  forgetSignature();
  await flowsView(".jaiph/factory/flows/a.jh");
  await settle();
  assert.deepEqual(chips().map(([label]) => label.toLowerCase()), ["saved", "compiles"]);
  assert.ok(chips().every(([, cls]) => cls.includes("ok")));

  checkProblems = [{ here: true, line: 1, col: 1, path: ui.flow.path, code: "E_PARSE", message: "bad" }];
  ui.flow.diagnostics = null;
  forgetSignature();
  await flowsView();
  await settle();
  assert.deepEqual(chips().map(([label]) => label), ["Saved", "Does not compile"]);
  assert.match(chips()[1][1], /bad/);
  assert.equal(problems().length, 1);
  assert.ok(save().disabled);

  checkProblems = [];
  forgetSignature();
  await flowsView(".jaiph/factory/flows/notes.md");
  await settle();
  assert.deepEqual(chips().map(([label]) => label), ["Saved"]);
  assert.equal(problems().length, 0);
});
