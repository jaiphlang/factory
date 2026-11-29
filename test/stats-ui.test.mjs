// Floor bottom tabs: Usage, Run stats, End to end stats. The choice is
// kept in this browser. The selected title is the heading with a brand
// underline; inactive titles are grey and smaller. Both stats tables share
// one style: lined-up numbers, a muted Outcomes column, and 4.5:1 outliers.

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
const statsTable = () => view.querySelectorAll("table").find((node) => node.className === "stats-table");
const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../web/styles.css"), "utf8");
const rule = (selector) => {
  const match = css.match(new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{([^}]+)\\}`));
  assert.ok(match, `missing ${selector}`);
  return match[1];
};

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
  assert.match(rule(".stats-tabs"), /border-bottom: 1px solid var\(--line\)/);
  assert.match(rule(".stats-tabs h2"), /border-bottom: 2px solid var\(--tab-active-line\)/);
  assert.match(rule(".stats-tabs button.stats-tab:focus-visible"), /outline: 2px solid var\(--blue\)/);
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

test("Run stats and End to end stats share the table style, a muted Outcomes column, and outlier marks", async () => {
  delete stored["jaiph-floor-stats"];
  let pending;
  const previous = hooks.refresh;
  hooks.refresh = () => { pending = floorView(); };
  forgetSignature();
  await floorView();
  tabButtons().find((button) => button.textContent === "Run stats").dispatchEvent({ type: "click" });
  await pending;
  const run = statsTable();
  assert.ok(run);
  const runHeads = run.querySelectorAll("th").map((th) => [th.textContent, th.className]);
  assert.deepEqual(runHeads, [
    ["Stage", ""], ["n", "num"], ["Min", "num"], ["Q1", "num"],
    ["Median", "num"], ["Q3", "num"], ["Max", "num"], ["Outcomes", "outcomes"],
  ]);
  const runCells = run.querySelectorAll("td");
  assert.ok(runCells.some((td) => td.className.split(/\s+/).includes("outcomes") && /1 failed/.test(td.textContent)));
  assert.ok(runCells.some((td) => td.className.split(/\s+/).includes("stat-high")));
  assert.ok(runCells.some((td) => td.className.split(/\s+/).includes("stat-hot")));
  tabButtons().find((button) => button.textContent === "End to end stats").dispatchEvent({ type: "click" });
  await pending;
  hooks.refresh = previous;
  const e2e = statsTable();
  assert.ok(e2e);
  assert.equal(e2e.querySelectorAll("th").some((th) => th.className === "outcomes"), false);
  assert.ok(e2e.querySelectorAll("th").every((th) => th.textContent === "Wait" || th.className === "num"));
  assert.ok(e2e.querySelectorAll("td").some((td) => td.className.split(/\s+/).includes("stat-high")));
  assert.match(rule(".stats-table th,\n.stats-table td"), /padding: var\(--space-8\) var\(--space-12\)/);
  assert.match(rule(".stats-table th"), /background: var\(--sunken\)/);
  assert.match(rule(".stats-table .num"), /text-align: right/);
  assert.match(rule(".stats-table .num"), /font-variant-numeric: tabular-nums/);
  assert.match(rule(".stats-table .outcomes"), /padding-left: var\(--space-16\)/);
  assert.match(rule(".stats-table + p"), /color: color-mix\(in oklab, var\(--muted\) 70%, var\(--navy\)\)/);
});

const lin = (c) => (c <= 0.040449936 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const gam = (c) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
function hexToOklab(hex) {
  const n = parseInt(hex.slice(1), 16);
  const r = lin(((n >> 16) & 255) / 255), g = lin(((n >> 8) & 255) / 255), b = lin((n & 255) / 255);
  const l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b;
  const m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b;
  const s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b;
  const l_ = Math.cbrt(l), m_ = Math.cbrt(m), s_ = Math.cbrt(s);
  return {
    L: 0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_,
    a: 1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_,
    b: 0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_,
  };
}
function oklchToOklab(L, C, H) {
  const h = (H * Math.PI) / 180;
  return { L, a: C * Math.cos(h), b: C * Math.sin(h) };
}
function mixOklab(A, B, t) {
  return { L: A.L * t + B.L * (1 - t), a: A.a * t + B.a * (1 - t), b: A.b * t + B.b * (1 - t) };
}
function oklabToRgb({ L, a, b }) {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.2914855480 * b;
  const l = l_ ** 3, m = m_ ** 3, s = s_ ** 3;
  const r = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const bl = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s;
  const clamp = (x) => Math.min(1, Math.max(0, gam(x)));
  return { r: clamp(r), g: clamp(g), b: clamp(bl) };
}
function contrast(fg, bg) {
  const lum = (c) => {
    const { r, g, b } = oklabToRgb(c);
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  };
  const L1 = lum(fg), L2 = lum(bg);
  return (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05);
}
function tokens(block) {
  const out = {};
  for (const [, name, value] of block.matchAll(/--([a-z0-9-]+):\s*([^;]+);/g)) out[name] = value.trim();
  return out;
}
function themeVars(kind) {
  const root = tokens(css.match(/:root \{([^}]+)\}/)[1]);
  if (kind !== "dark") return root;
  return { ...root, ...tokens(css.match(/\[data-theme="dark"\] \{([^}]+)\}/)[1]) };
}
function resolve(expr, vars) {
  const raw = String(expr).trim();
  if (raw.startsWith("var(--")) return resolve(vars[raw.slice(6, -1)], vars);
  const mix = raw.match(/^color-mix\(in okl(?:ab|ch),\s*(.+)\s+(\d+)%,\s*(.+)\)$/);
  if (mix) return mixOklab(resolve(mix[1], vars), resolve(mix[3], vars), Number(mix[2]) / 100);
  const hex = raw.match(/^#([0-9a-f]{6})$/i);
  if (hex) return hexToOklab(raw);
  const lch = raw.match(/^oklch\(\s*([\d.]+)(%?)\s+([\d.]+)\s+([\d.]+)\s*\)$/);
  if (lch) return oklchToOklab(lch[2] ? Number(lch[1]) / 100 : Number(lch[1]), Number(lch[3]), Number(lch[4]));
  throw new Error(`unparsed ${raw}`);
}

test("outlier yellow and red keep their hue, add weight, and meet 4.5:1 in both themes", () => {
  const yellowRule = rule(".stats-table .stat-high");
  const redRule = rule(".stats-table .stat-hot");
  assert.match(yellowRule, /font-weight: 650/);
  assert.match(redRule, /font-weight: 650/);
  const yellow = yellowRule.match(/color: ([^;]+);/)[1];
  const red = redRule.match(/color: ([^;]+);/)[1];
  assert.match(yellow, /var\(--yellow\)/);
  assert.match(red, /var\(--red\)/);
  for (const kind of ["light", "dark"]) {
    const vars = themeVars(kind);
    const surface = resolve(vars.surface, vars);
    for (const [name, expr] of [["yellow", yellow], ["red", red]]) {
      const ratio = contrast(resolve(expr, vars), surface);
      assert.ok(ratio >= 4.5, `${kind} ${name} is ${ratio.toFixed(3)}:1`);
    }
  }
});
