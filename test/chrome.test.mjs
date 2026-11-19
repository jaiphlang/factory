// Top bar, Settings pause/theme/isolation, and the paused banner's Resume.
// Drawn on a small fake DOM (there is no browser in the test suite).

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
    this.style = { setProperty() {}, removeProperty() {} };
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

const slots = {
  view: new Element("main"),
  toast: new Element("div"),
  "page-error": new Element("div"),
  project: new Element("small"),
  nav: new Element("nav"),
  "top-side": new Element("div"),
};
const root = new Element("html");
const stored = {};
globalThis.Node = FakeNode;
globalThis.document = {
  title: "",
  documentElement: root,
  createElement: (tag) => new Element(tag),
  createElementNS: (ns, tag) => new Element(tag),
  createTextNode: (text) => new Text(text),
  getElementById: (id) => slots[id] ?? null,
  activeElement: null,
};
globalThis.window = { scrollY: 0, scrollTo() {} };
globalThis.location = { hash: "#/" };
globalThis.localStorage = {
  getItem: (key) => stored[key] ?? null,
  setItem: (key, value) => { stored[key] = String(value); },
  removeItem: (key) => { delete stored[key]; },
};

const status = {
  project: "demo",
  counts: {},
  needs_you: [],
  in_flight: [],
  policy: {
    max_parallel_builds: 1, risk_threshold: 5, auto_merge: "low", auto_merge_max_lines: 200,
    proposals: "manual", usage_gate: true, max_review_fixes: 2, max_runs_per_day: 80, sensitive_paths: [],
  },
  budget: { used: 0, limit: 80, exhausted: false },
  usage: { enabled: true, state: "ok", last: { at: new Date().toISOString(), tiers: {}, why: "", readings: {} } },
  clone: { workspace: "/repo", path: "/clone", ahead: 0 },
  base_branch: "main",
  paused: false,
  setup: [],
  last_error: null,
  isolation: "docker",
  worker_image: "example/worker:9",
  demo: true,
  agent: { ok: true, at: new Date().toISOString() },
  check: "npm test",
  context: [],
  ledger: "/ledger",
  drop_folder: "/drop",
  config_file: "/config",
};

let posted = null;
globalThis.fetch = async (url, opts = {}) => {
  if (url === "/api/pause") {
    posted = JSON.parse(opts.body);
    status.paused = posted.paused;
    return { ok: true, status: 200, text: async () => JSON.stringify({ paused: status.paused }) };
  }
  const body = url === "/api/status" ? status : {};
  return { ok: true, status: 200, text: async () => JSON.stringify(body) };
};

const { banners, renderChrome } = await import("../web/views/chrome.js");
const { settingsView } = await import("../web/views/settings.js");
const { forgetSignature, hooks, ui, view } = await import("../web/lib/state.js");
const { h } = await import("../web/lib/dom.js");

hooks.refresh = async () => {};
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const buttonsNamed = (root, name) => root.all().filter((node) => node.tag === "button" && node.textContent === name);

test("the top bar shows Search and the demo chip, not Pause, theme, or isolation", () => {
  ui.status = { ...status, paused: true, isolation: "host" };
  renderChrome();
  const side = slots["top-side"].textContent;
  assert.match(side, /Search/);
  assert.match(side, /demo agent/);
  assert.doesNotMatch(side, /Pause|Resume/);
  assert.doesNotMatch(side, /sandboxed|no sandbox/);
  assert.doesNotMatch(side, /☀|☾/);
});

test("without the demo agent the top bar is Search only", () => {
  ui.status = { ...status, demo: false, paused: false };
  renderChrome();
  assert.equal(slots["top-side"].textContent.replace(/\s+/g, " ").trim(), "Search");
});

test("Settings can pause, and the paused banner has Resume", async () => {
  status.paused = false;
  posted = null;
  forgetSignature();
  await settingsView();
  const pause = buttonsNamed(view, "Pause")[0];
  assert.ok(pause, "Settings has Pause");
  pause.click();
  await flush();
  assert.equal(posted.paused, true);

  ui.status = { ...status, paused: true, setup: [] };
  const wrap = h("div", {}, banners());
  const resume = buttonsNamed(wrap, "Resume")[0];
  assert.ok(resume, "paused banner has Resume");
  posted = null;
  resume.click();
  await flush();
  assert.equal(posted.paused, false);
});

test("Settings switches theme into jaiph-theme", async () => {
  status.paused = false;
  forgetSignature();
  await settingsView();
  const theme = view.all().find((node) => node.tag === "select" && /Light/.test(node.textContent) && /Dark/.test(node.textContent));
  assert.ok(theme, "Appearance has Light/Dark");
  theme.value = "dark";
  theme.dispatchEvent({ type: "change", target: theme });
  assert.equal(stored["jaiph-theme"], "dark");
  assert.equal(document.documentElement.getAttribute("data-theme"), "dark");
  theme.value = "light";
  theme.dispatchEvent({ type: "change", target: theme });
  assert.equal(stored["jaiph-theme"], "light");
  assert.equal(document.documentElement.getAttribute("data-theme"), null);
});

test("Settings explains Docker isolation and shows the worker image", async () => {
  status.isolation = "docker";
  status.paused = false;
  forgetSignature();
  await settingsView();
  const text = view.textContent;
  assert.match(text, /Agents run in a container with the repository mounted read-only/);
  assert.match(text, /example\/worker:9/);
  assert.match(text, /--isolation/);
  assert.match(text, /FACTORY_ISOLATION/);
  assert.match(text, /FACTORY_WORKER_IMAGE/);
  assert.match(text, /JAIPH_RUNTIME/);
  assert.doesNotMatch(text, /sandboxed/);
});

test("Settings explains host isolation and hides the worker image", async () => {
  status.isolation = "host";
  status.paused = false;
  forgetSignature();
  await settingsView();
  const text = view.textContent;
  assert.match(text, /Agents run as you, with no sandbox/);
  assert.match(text, /--isolation/);
  assert.doesNotMatch(text, /example\/worker:9/);
  assert.doesNotMatch(text, /Worker image/);
});
