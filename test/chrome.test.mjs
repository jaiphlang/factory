// Top bar, Settings pause/theme/isolation/worker image, and the paused banner's Resume.
// Drawn on a small fake DOM (there is no browser in the test suite).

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
  after(node) { node.parent = this.parent; this.parent.children.splice(this.parent.children.indexOf(this) + 1, 0, node); }
  remove() { this.parent.children.splice(this.parent.children.indexOf(this), 1); }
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
  footer: new Element("footer"),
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
    max_parallel_builds: 1, min_safety: 6, auto_land: "low", auto_land_max_lines: 200,
    usage_gate: true, max_review_fixes: 2, max_runs_per_day: 80, sensitive_paths: [],
    min_confidence: 7, min_quality: 7, rebuild_below_quality: 5,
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
  worker_image_saved: "",
  worker_image_next: "example/worker:9",
  restartable: true,
  demo: true,
  agent: { ok: true, at: new Date().toISOString() },
  check: "npm test",
  context: [],
  ledger: "/ledger",
  drop_folder: "/drop",
  config_file: "/config",
};

let posted = null;
let settingsReply = "{}";
// Every POST to settings or restart, in order; `refuse` answers the next one with an error.
const writes = [];
let refuse = null;
let confirmed = true;
globalThis.confirm = () => confirmed;
globalThis.fetch = async (url, opts = {}) => {
  if (url === "/api/pause") {
    posted = JSON.parse(opts.body);
    status.paused = posted.paused;
    return { ok: true, status: 200, text: async () => JSON.stringify({ paused: status.paused }) };
  }
  if (url === "/api/settings" || url === "/api/restart") {
    writes.push({ url, body: JSON.parse(opts.body) });
    if (refuse) {
      const error = refuse;
      refuse = null;
      return { ok: false, status: 409, text: async () => JSON.stringify({ error }) };
    }
    return { ok: true, status: url === "/api/restart" ? 202 : 200, text: async () => (url === "/api/settings" ? settingsReply : "{}") };
  }
  const body = url === "/api/status" ? status : {};
  return { ok: true, status: 200, text: async () => JSON.stringify(body) };
};

const { banners, renderChrome, showLogin, showRefreshError } = await import("../web/views/chrome.js");
const { Unauthorized } = await import("../web/lib/api.js");
const { settingsView } = await import("../web/views/settings.js");
const { slider } = await import("../web/views/parts.js");
const { forgetSignature, hooks, paint, ui, view } = await import("../web/lib/state.js");
const { clearPageError, clearRefreshError, h, notice, pageError, pageNotes, placePageError } = await import("../web/lib/dom.js");

hooks.refresh = async () => {};
// The time every notice ends in.
const AGO = / (just now|\d+ (min|h) ago)$/;
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const buttonsNamed = (root, name) => root.all().filter((node) => node.tag === "button" && node.textContent === name);

test("the top bar shows Search and the demo chip, not Pause, theme, or isolation", () => {
  ui.status = { ...status, paused: true, isolation: "host" };
  renderChrome();
  const side = slots["top-side"].textContent;
  assert.match(side, /Search/);
  assert.match(side, /Demo agent/);
  assert.doesNotMatch(side, /Pause|Resume/);
  assert.doesNotMatch(side, /sandboxed|no sandbox/);
  assert.doesNotMatch(side, /☀|☾/);
});

test("the top bar lists every page in the nav, with no More menu, and marks the current one", () => {
  ui.status = { ...status };
  location.hash = "#/factories";
  renderChrome();
  const nav = slots.nav;
  assert.deepEqual(nav.children.map((node) => node.textContent),
    ["Floor", "Issues", "Schedules", "Resources", "Factories", "Flows", "Runs", "Settings", "Help"]);
  assert.ok(!nav.children.some((node) => node.tag === "details"));
  assert.equal(nav.children.find((node) => node.textContent === "Factories").attrs["aria-current"], "page");
  location.hash = "#/";
});

test("without the demo agent the top bar is Search only", () => {
  ui.status = { ...status, demo: false, paused: false };
  renderChrome();
  assert.equal(slots["top-side"].textContent.replace(/\s+/g, " ").trim(), "Search");
});

test("the footer shows the factory's version from the status", () => {
  ui.status = { ...status, version: "0.1.0" };
  renderChrome();
  assert.equal(slots.footer.textContent, "Jaiph Factory 0.1.0");
});

test("the document title names the page", () => {
  ui.status = { ...status, needs_you: [{ id: "I-1" }, { id: "I-2" }] };
  location.hash = "#/";
  renderChrome();
  assert.equal(document.title, "(2) Floor · demo · Jaiph Factory");
  location.hash = "#/issues";
  renderChrome();
  assert.equal(document.title, "(2) Issues · demo · Jaiph Factory");
  location.hash = "#/issue/I-1";
  renderChrome();
  assert.equal(document.title, "(2) Issue · demo · Jaiph Factory");
  ui.status = { ...status, needs_you: [] };
  location.hash = "#/runs";
  renderChrome();
  assert.equal(document.title, "Runs · demo · Jaiph Factory");
  location.hash = "#/";
});

test("a failed refresh after the first paint stays on the page as a banner", () => {
  forgetSignature();
  paint(["shown"], () => [h("p", {}, "the last good page")]);
  showRefreshError(new Error("the ledger is unreadable"));
  assert.match(view.textContent, /the last good page/);
  assert.match(slots["page-error"].textContent, /the ledger is unreadable\. Try again, or reload\./);
  assert.match(slots["page-error"].textContent, /Dismiss/);
});

test("a later successful refresh removes the refresh error", () => {
  forgetSignature();
  paint(["shown"], () => [h("p", {}, "the last good page")]);
  showRefreshError(new Error("the ledger is unreadable"));
  assert.match(slots["page-error"].textContent, /the ledger is unreadable\. Try again, or reload\./);
  ui.status = { ...status };
  renderChrome();
  clearRefreshError();
  assert.equal(slots["page-error"].textContent, "");
  assert.match(view.textContent, /the last good page/);
});

test("a successful refresh does not dismiss an action error", () => {
  pageError("Could not save");
  clearRefreshError();
  assert.match(slots["page-error"].textContent, /Could not save/);
  assert.match(slots["page-error"].textContent, /Dismiss/);
});

test("a page that draws its notices shows the error among them, not above the page", () => {
  clearPageError();
  ui.status = { ...status };
  let repaints = 0;
  const draw = () => {
    forgetSignature();
    paint(["notices", repaints], () => [h("div", { class: "stack" }, banners())]);
    placePageError();
  };
  pageNotes.repaint = () => { repaints += 1; draw(); };
  pageError("Could not save");
  assert.equal(repaints, 1, "setting the error repaints the page");
  const shown = view.querySelector("[data-page-error]");
  assert.ok(shown, "the error is in the page's notices");
  assert.match(shown.textContent, /Could not save/);
  assert.equal(slots["page-error"].textContent, "", "and not above the page");
  // The same error again changes nothing.
  pageError("Could not save");
  assert.equal(repaints, 1);
  // Dismiss clears it from the notices.
  shown.querySelector("button").click();
  assert.equal(view.querySelector("[data-page-error]"), null);
  assert.equal(slots["page-error"].textContent, "");
  pageNotes.repaint = placePageError;
});

test("a refresh error never flashes above a page that draws its notices, and the cached repaint keeps it", async () => {
  clearPageError();
  ui.status = { ...status };
  let repaint;
  // As in app.js: the repaint draws from the cache later, then places the error.
  pageNotes.repaint = () => {
    repaint = Promise.resolve().then(() => {
      forgetSignature();
      paint(["notices-async"], () => [h("div", { class: "stack" }, banners())]);
      placePageError();
    });
  };
  showRefreshError(new Error("fetch failed"));
  assert.equal(slots["page-error"].textContent, "", "nothing above the page before the repaint");
  await repaint;
  const shown = view.querySelector("[data-page-error]");
  assert.ok(shown, "the error is among the notices");
  assert.match(shown.textContent, /fetch failed\. Try again, or reload\./);
  assert.equal(slots["page-error"].textContent, "");
  clearPageError();
  pageNotes.repaint = placePageError;
});

test("a page without notices keeps the error above the page", () => {
  forgetSignature();
  paint(["plain"], () => [h("p", {}, "a run")]);
  pageError("Could not cancel");
  assert.match(slots["page-error"].textContent, /Could not cancel/);
  clearPageError();
  assert.equal(slots["page-error"].textContent, "");
});

test("refresh repaints from the cache when a page error changes and never asks the server for it", () => {
  const app = readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
  assert.match(app, /pageNotes\.repaint = \(\) => refresh\(true, "repaint"\)/);
  assert.match(app, /if \(mode === "repaint" \|\| /);
});

test("refresh clears the refresh error after a paint the server answered, not after one from the cache", () => {
  const app = readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
  assert.match(app, /renderChrome\(\);\s*if \(answered\) clearRefreshError\(\);/);
  assert.match(app, /fromCache\(\(\) => draw\(false\)\)/);
});

test("a 401 after the first paint says the session ended", () => {
  forgetSignature();
  paint(["shown"], () => [h("p", {}, "working")]);
  showRefreshError(new Unauthorized());
  const form = view.all().find((node) => node.tag === "form" && node.classList.contains("login"));
  assert.match(form.textContent, /The session ended\. Sign in again with the login link or the factory token\./);
  assert.doesNotMatch(view.textContent, /Open the login link the factory printed/);
});

test("a 401 on the first visit still explains the login link", () => {
  forgetSignature();
  view.replaceChildren();
  showLogin();
  const form = view.all().find((node) => node.tag === "form" && node.classList.contains("login"));
  assert.match(form.textContent, /Open the login link the factory printed/);
  assert.doesNotMatch(view.textContent, /The session ended/);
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

test("on a page without the flow widget the notices are the first content", async () => {
  status.paused = true;
  forgetSignature();
  try { await settingsView(); } finally { status.paused = false; }
  const first = view.children.find((node) => node instanceof Element);
  assert.match(first.textContent, /The factory is paused/);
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

test("Settings no longer shows related repositories: they moved to Resources", async () => {
  forgetSignature();
  await settingsView();
  assert.doesNotMatch(view.textContent, /Related repositories/);
});

test("Settings keeps Check, Landing, Agents and Where agents run open; folds the rest", async () => {
  status.health = { findings: [], interventions: [], idle: null };
  forgetSignature();
  await settingsView();
  delete status.health;
  const headings = view.all().filter((node) => node.tag === "h2").map((node) => node.textContent);
  for (const heading of ["Check command", "Landing without you", "Agents and limits", "Where agents run", "Health", "Usage"]) {
    assert.ok(headings.includes(heading), heading);
  }
  assert.ok(!headings.includes("Gates"));
  assert.ok(!headings.includes("Scores"));
  const folded = view.all().filter((node) => node.tag === "details" && node.className.split(/\s+/).includes("more"));
  const labels = folded.map((node) => node.children[0]?.textContent);
  assert.deepEqual(labels, ["Health", "Usage", "Appearance (light)", "Where things are"]);
  for (const node of folded) assert.equal(node.attrs.open, undefined, "folded sections stay closed");
  assert.match(view.textContent, /Agent runs per 24 hours/);
  assert.match(view.textContent, /Isolation/);
  assert.doesNotMatch(view.textContent, / · parent| · own/, "a factory with no parent does not label sources");
});

const mergePanel = () => view.all().find((node) => node.tag === "section" && node.children[0]?.textContent === "Landing without you");
const rangesIn = (node) => node.all().filter((el) => el.tag === "input" && el.attrs.type === "range");
const closest = (node, tag) => { for (let n = node; n; n = n.parent) if (n.tag === tag) return n; return null; };
const styles = () => readFileSync(new URL("../web/styles.css", import.meta.url), "utf8");

test("Settings merges Gates and Scores into one panel of sliders", async () => {
  forgetSignature();
  await settingsView();
  const panel = mergePanel();
  assert.ok(panel, "Landing without you is a panel");
  const ranges = rangesIn(panel);
  assert.equal(ranges.length, 4, "safety plus three scores");
  assert.equal(ranges[0].getAttribute("aria-label"), "Lowest safety accepted without you");
  assert.equal(ranges[0].attrs.min, "1");
  assert.equal(ranges[0].attrs.max, "11");
  assert.equal(view.querySelector('[name="min_confidence"]').attrs.type, "range");
  assert.equal(view.querySelector('[name="min_quality"]').attrs.type, "range");
  assert.equal(view.querySelector('[name="rebuild_below_quality"]').attrs.type, "range");
  assert.equal(view.querySelector('[name="min_confidence"]').attrs["data-keep"], "score:min_confidence:7");
  assert.match(panel.textContent, /What are the guardrails\?/);
  assert.match(panel.textContent, /What do the scores mean\?/);
  const selects = panel.all().filter((node) => node.tag === "select" && !node.attrs["data-save-to"]);
  assert.equal(selects.length, 2, "auto-merge and largest patch stay selects");
  assert.ok(selects.some((node) => node.children.some((opt) => opt.value === "800")));
});

test("Settings shows a calibration table per score band and flags a gap of 4", async () => {
  status.calibration = {
    confidence: [{ score: 8, issues: 14, requested_changes: 2, merge_check_failed: 1, reverted: 0 }],
    quality: [{ score: 7, issues: 10, requested_changes: 1, merge_check_failed: 0, reverted: 1 }],
    unscored: { score: null, issues: 3, requested_changes: 0, merge_check_failed: 0, reverted: 0 },
    flagged: [{ id: "I-0001", confidence: 9, quality: 5, safety: 9, gap: 4 }],
  };
  forgetSignature();
  await settingsView();
  const panel = mergePanel();
  assert.match(panel.textContent, /issues scored 8: 2 of 14 needed changes/);
  assert.match(panel.textContent, /issues scored 7: 1 of 10 needed changes/);
  assert.match(panel.textContent, /issues without scores: 0 of 3 needed changes/);
  assert.match(panel.textContent, /I-0001/);
  assert.match(panel.textContent, /Confidence 4\+ above quality/);
  const headings = view.all().filter((node) => node.tag === "h2").map((node) => node.textContent);
  assert.ok(!headings.includes("Calibration"));
  assert.ok(!headings.includes("Scores"));
  const tables = panel.all().filter((node) => node.tag === "table");
  assert.equal(tables.length, 2);
});

test("Settings range sliders take at least half the panel", () => {
  const css = styles();
  const rule = css.match(/\.panel input\[type=["']range["']\]\s*\{([^}]+)\}/);
  assert.ok(rule, "panel range inputs have a width rule");
  assert.match(rule[1], /min-width:\s*50%/);
  assert.match(rule[1], /flex:\s*1 1 50%/);
  assert.doesNotMatch(css, /:has\(>\s*input\[type=["']range["']\]\)[^{]*\{[^}]*flex-wrap:\s*nowrap/,
    "nowrap is not needed to keep a 50% slider beside its value, and it blocks field-error wrap");
});

test("moving a score slider and Save sends all three scores; an invalid pair is refused", async () => {
  forgetSignature();
  writes.length = 0;
  await settingsView();
  const conf = view.querySelector('[name="min_confidence"]');
  const quality = view.querySelector('[name="min_quality"]');
  const rebuild = view.querySelector('[name="rebuild_below_quality"]');
  conf.value = "6";
  conf.dispatchEvent({ type: "input", target: conf });
  assert.equal(conf.nextElementSibling.textContent, "6");
  conf.dispatchEvent({ type: "change", target: conf });
  await flush();
  assert.equal(writes.length, 0, "score sliders do not save until Save");

  const form = closest(conf, "form");
  form.dispatchEvent({ type: "submit", target: form, preventDefault() {} });
  await flush();
  await flush();
  assert.deepEqual(writes[0].body, { policy: { min_confidence: 6, min_quality: 7, rebuild_below_quality: 5 } });

  writes.length = 0;
  quality.value = "4";
  rebuild.value = "8";
  refuse = "policy.rebuild_below_quality (8) must not be above policy.min_quality (4): a patch rebuilt for its quality would otherwise pass it";
  form.dispatchEvent({ type: "submit", target: form, preventDefault() {} });
  await flush();
  await flush();
  assert.deepEqual(writes[0].body.policy, { min_confidence: 6, min_quality: 4, rebuild_below_quality: 8 });
  assert.equal(rebuild.getAttribute("aria-invalid"), "true");
  const error = rebuild.nextElementSibling;
  assert.equal(error.className, "field-error");
  assert.equal(error.attrs.role, "alert");
  assert.match(error.textContent, /must not be above policy\.min_quality/);
  assert.equal(rebuild.parent.className, "row");
  assert.equal(error.parent, rebuild.parent, "error is in the slider row so wrap CSS applies");
  assert.equal(error.nextElementSibling?.tag, "output", "live value stays in the row; wrap CSS puts the error under both");
  const wrap = styles().match(/\.row \.field-error\s*\{([^}]+)\}/);
  assert.ok(wrap, "row field errors wrap under the field");
  assert.match(wrap[1], /flex-basis:\s*100%/);
  assert.match(wrap[1], /order:\s*3/);
  assert.doesNotMatch(styles(), /:has\(>\s*input\[type=["']range["']\]\)[^{]*\{[^}]*flex-wrap:\s*nowrap/,
    "slider rows keep .row wrap so a field-error sits under the field, not beside the thumb");
});

test("a child Settings names where each merge value comes from and notes a looser one", async () => {
  status.policy_sources = { min_safety: "parent", auto_land: "own", auto_land_max_lines: "parent", sensitive_paths: "own" };
  status.policy_notes = { min_safety: "3 is below the parent's 8, so 8 applies" };
  status.policy_held = false;
  status.policy_stale = true;
  status.policy = { ...status.policy, min_safety: 8, sensitive_paths: ["secrets/", "deploy/"] };
  forgetSignature();
  try {
    await settingsView();
    const panel = mergePanel();
    assert.match(panel.textContent, /Landing without you · own/);
    assert.match(panel.textContent, /Lowest safety accepted without you \(1-11\) · parent/);
    assert.match(panel.textContent, /Largest patch landed without you \(changed lines\) · parent/);
    assert.match(panel.textContent, /Sensitive paths · own/);
    assert.match(panel.textContent, /secrets\/, deploy\//);
    assert.match(panel.textContent, /3 is below the parent's 8, so 8 applies/);
    assert.match(panel.textContent, /Parent did not answer; its last policy still applies/);
    const warns = panel.all().filter((node) => node.className === "field-warn");
    assert.equal(warns.length, 2);
    assert.ok(warns.every((node) => node.attrs.role === "status"));
  } finally {
    delete status.policy_sources;
    delete status.policy_notes;
    delete status.policy_held;
    delete status.policy_stale;
    status.policy = { ...status.policy, min_safety: 6, sensitive_paths: [] };
    forgetSignature();
  }
});

test("Settings says nothing merges when the parent policy has not been read", async () => {
  status.policy_sources = { min_safety: "own", auto_land: "parent", auto_land_max_lines: "own", sensitive_paths: "own" };
  status.policy_notes = { auto_land: "the parent's policy has not been read; nothing merges until it has" };
  status.policy_held = true;
  status.policy = { ...status.policy, auto_land: "off" };
  forgetSignature();
  try {
    await settingsView();
    const panel = mergePanel();
    assert.match(panel.textContent, /Landing without you · parent/);
    assert.match(panel.textContent, /the parent's policy has not been read; nothing merges until it has/);
    assert.doesNotMatch(panel.textContent, /Lowest safety accepted without you \(1-11\) · /);
    assert.doesNotMatch(panel.textContent, /Sensitive paths/);
  } finally {
    delete status.policy_sources;
    delete status.policy_notes;
    delete status.policy_held;
    status.policy = { ...status.policy, auto_land: "low" };
    forgetSignature();
  }
});

test("a per-machine field shows its source, Save to and Reset, and a machine save reports no commit", async () => {
  status.overrides = ["policy.max_parallel_builds"];
  status.policy = { ...status.policy, max_parallel_builds: 3 };
  settingsReply = JSON.stringify({ commit: false });
  forgetSignature();
  writes.length = 0;
  try {
    await settingsView();
    const field = view.all().find((node) => node.className === "field" && node.textContent.includes("Builds at the same time"));
    assert.match(field.textContent, /This machine/);
    const picker = field.querySelector("[data-save-to]");
    assert.equal(picker.getAttribute("aria-label"), "Save to");
    assert.equal(picker.value, "machine");
    assert.ok(picker.children.some((option) => option.textContent === "Repository"));
    const reset = field.all().find((node) => node.tag === "button" && node.textContent === "Reset");
    assert.equal(reset.getAttribute("aria-label"), "Reset to the repository default");
    const builds = field.querySelector('[aria-label="Builds at the same time"]');
    builds.value = "4";
    builds.dispatchEvent({ type: "change", target: builds });
    builds.dispatchEvent({ type: "blur", target: builds });
    await flush();
    await flush();
    assert.deepEqual(writes, [{ url: "/api/settings", body: { policy: { max_parallel_builds: 4 }, where: "machine" } }]);
    assert.equal(slots.toast.textContent, "Saved on this machine.");
    assert.doesNotMatch(slots.toast.textContent, /commit/);
  } finally {
    delete status.overrides;
    status.policy = { ...status.policy, max_parallel_builds: 1 };
    settingsReply = "{}";
  }
});

test("the safety slider still saves on change", async () => {
  forgetSignature();
  writes.length = 0;
  await settingsView();
  const safety = rangesIn(mergePanel())[0];
  safety.value = "3";
  safety.dispatchEvent({ type: "change", target: safety });
  safety.dispatchEvent({ type: "blur", target: safety });
  await flush();
  await flush();
  assert.deepEqual(writes, [{ url: "/api/settings", body: { policy: { min_safety: 3 } } }]);
});

const imageInput = () => view.querySelector('[name="worker_image"]');
const imageForm = () => imageInput().parent;
const submit = (form) => form.dispatchEvent({ type: "submit", target: form, preventDefault() {} });
const drawImage = async (fields) => {
  Object.assign(status, { isolation: "docker", paused: false, worker_image: "example/worker:9", worker_image_saved: "", worker_image_next: "example/worker:9", restartable: true }, fields);
  writes.length = 0;
  forgetSignature();
  await settingsView();
};

test("Settings explains Docker isolation and edits the worker image", async () => {
  await drawImage({});
  const text = view.textContent;
  assert.match(text, /Agents run in a container with the repository mounted read-only/);
  assert.equal(imageInput().value, "example/worker:9");
  assert.equal(imageInput().getAttribute("aria-label"), "Worker image");
  assert.ok(buttonsNamed(imageForm(), "Save")[0], "the image has Save");
  assert.match(text, /--isolation/);
  assert.match(text, /FACTORY_ISOLATION/);
  assert.match(text, /SSH workers are experimental/);
  // The precedence, and when a change applies, replace the old env-only hint.
  assert.match(text, /This setting, else FACTORY_WORKER_IMAGE, else jaiph-factory\/worker:latest; applies on restart/);
  assert.doesNotMatch(text, /JAIPH_RUNTIME/);
  assert.doesNotMatch(text, /sandboxed/);
  // The shared Reset is on the row. Nothing is pending, so there is no restart notice.
  const imageResets = imageInput().parent.parent.all().filter((node) => node.tag === "button" && node.textContent === "Reset");
  assert.equal(imageResets.length, 1, "the worker image row has only the shared Reset");
  assert.equal(imageResets[0].getAttribute("aria-label"), "Reset to the repository default");
  assert.equal(buttonsNamed(view, "Restart").length, 0);
  assert.doesNotMatch(text, /until the factory restarts/);
});

test("saving the worker image sends it trimmed; an empty one is refused before sending", async () => {
  await drawImage({});
  imageInput().value = "  registry.example/team/worker:2 ";
  submit(imageForm());
  await flush();
  assert.deepEqual(writes, [{ url: "/api/settings", body: { worker_image: "registry.example/team/worker:2", where: "machine" } }]);

  await drawImage({});
  imageInput().value = "   ";
  submit(imageForm());
  await flush();
  assert.equal(writes.length, 0);
  assert.equal(imageInput().getAttribute("aria-invalid"), "true");
  assert.match(imageInput().nextElementSibling.textContent, /Enter an image such as registry\/name:tag/);
});

test("Settings shows one restart banner: the update's, not also the worker image's", async () => {
  const update = { version: "0.1.1", current: "0.1.0", url: "https://github.com/jaiphlang/factory/releases/tag/v0.1.1", notes: "", can_update: true, blocker: null, note: "", summary: "", manual_steps: [], waiting: null };
  await drawImage({ worker_image_saved: "example/worker:10", worker_image_next: "example/worker:10", update });
  try {
    assert.match(view.textContent, /A new version of the factory is available\./);
    assert.equal(view.textContent.includes("Agents use example/worker:9 until the factory restarts"), false);
    assert.equal(buttonsNamed(view, "Restart").length, 0);
    await drawImage({ update: { ...update, can_update: false, auto_refused: "v0.1.1 is not signed by the trusted release key, so this version stays in place." } });
    assert.match(view.textContent, /v0\.1\.1 is not signed by the trusted release key, so this version stays in place\./);
    assert.equal(view.textContent.includes("A new version of the factory is available."), false, "the refusal replaces the generic sentence");
  } finally {
    delete status.update;
  }
  await drawImage({ worker_image_saved: "example/worker:10", worker_image_next: "example/worker:10" });
  assert.match(view.textContent, /Agents use example\/worker:9 until the factory restarts/, "without an update the image notice returns");
});

test("a refused worker image stays in the field with the server's message under it", async () => {
  await drawImage({});
  refuse = "worker_image must be one image reference like registry/name:tag";
  imageInput().value = "bad;image";
  submit(imageForm());
  await flush();
  await flush();
  assert.equal(writes.length, 1);
  assert.equal(imageInput().value, "bad;image");
  assert.match(imageInput().nextElementSibling.textContent, /must be one image reference/);
});

test("a saved worker image waits for a restart, offered with a confirmed Restart", async () => {
  await drawImage({ worker_image_saved: "example/worker:10", worker_image_next: "example/worker:10" });
  assert.equal(imageInput().value, "example/worker:10");
  assert.match(view.textContent, /Agents use example\/worker:9 until the factory restarts/);
  const restart = buttonsNamed(view, "Restart")[0];
  assert.ok(restart, "the notice has Restart");

  confirmed = false;
  restart.click();
  await flush();
  assert.equal(writes.length, 0, "a declined confirmation sends nothing");

  confirmed = true;
  restart.click();
  await flush();
  assert.deepEqual(writes, [{ url: "/api/restart", body: {} }]);
});

test("Reset on the worker image drops this machine's override", async () => {
  await drawImage({ worker_image: "example/worker:10", worker_image_saved: "example/worker:10", worker_image_next: "example/worker:10" });
  // In use already: no restart notice. One shared Reset, not a second image button.
  assert.equal(buttonsNamed(view, "Restart").length, 0);
  const resets = imageInput().parent.parent.all().filter((node) => node.tag === "button" && node.textContent === "Reset");
  assert.equal(resets.length, 1);
  resets[0].click();
  await flush();
  assert.deepEqual(writes, [{ url: "/api/settings", body: { reset: "worker_image" } }]);
});

test("a factory its launcher cannot restart says to restart it yourself, with no Restart", async () => {
  await drawImage({ worker_image_saved: "example/worker:10", worker_image_next: "example/worker:10", restartable: false });
  assert.match(view.textContent, /until the factory restarts/);
  assert.match(view.textContent, /Restart it yourself/);
  assert.equal(buttonsNamed(view, "Restart").length, 0);
});

test("Settings explains host isolation and hides the worker image", async () => {
  status.isolation = "host";
  status.paused = false;
  forgetSignature();
  await settingsView();
  const text = view.textContent;
  assert.match(text, /Agents run as you, with no sandbox/);
  assert.match(text, /--isolation/);
  assert.match(text, /SSH workers are experimental/);
  assert.doesNotMatch(text, /example\/worker:9/);
  assert.doesNotMatch(text, /Worker image/);
  assert.equal(view.querySelector('[name="worker_image"]'), null);
  assert.doesNotMatch(text, /FACTORY_WORKER_IMAGE/);
});

test("a worker banner says what waits, and the shipped workflows in plain words", () => {
  const worker = { issue: "I-0007", log: ["E_PARSE flows/factory.jh"] };
  ui.status = { ...status, paused: false, worker: { ...worker, problems: [
    { role: "agent", label: "agent worker (container)", kind: "down", error: "The worker image x is not on this machine." },
    { role: "host", label: "host worker", kind: "shipped", commit: "", failed: "abcdef1234", error: "E_PARSE flows/factory.jh" },
  ] } };
  const [down, shipped] = h("div", {}, banners()).all().filter((node) => node.attrs.role === "status");
  assert.match(down.textContent, /^The worker image x is not on this machine\. Agent work waits until it starts/);
  assert.match(shipped.textContent, /^The host worker could not load the workflows at abcdef1 and none loaded before, so it runs the shipped ones, for syncing and landing only\. I-0007 fixes them\./);
});

test("a down worker banner always has a message, and last_error is not shown twice", () => {
  const worker = { issue: "", log: ["line one", "line two"] };
  const down = { role: "agent", label: "agent worker (container)", kind: "down" };
  const shown = () => h("div", {}, banners()).all().filter((node) => node.attrs.role === "status");
  ui.status = { ...status, paused: false, setup: [], last_error: "", worker: { ...worker, problems: [down] } };
  let [banner, ...rest] = shown();
  assert.equal(rest.length, 0);
  assert.match(banner.textContent, /^Unknown error: the agent worker \(container\) is down\. Agent work waits/);
  assert.equal(buttonsNamed(banner, "Retry now").length, 0, "a local container shows no button");
  assert.match(banner.textContent, /line two/);
  ui.status = { ...status, paused: false, setup: [], last_error: "Docker said no.", worker: { ...worker, problems: [down] } };
  [banner, ...rest] = shown();
  assert.equal(rest.length, 0, "last_error shows once");
  assert.match(banner.textContent, /^Docker said no\. Agent work waits/);
});

test("a notice with no text shows the fallback sentence", () => {
  const box = notice("error", h("button", { class: "link" }, "Retry now"));
  assert.match(box.textContent, /^Something needs your attention, but no details were given\./);
});

test("a wait cycle is one warning notice, and none without a cycle", () => {
  const text = "I-0001, I-0002 wait for each other, so none of them can start. Remove one of the dependencies or reject one of the issues.";
  ui.status = { ...status, paused: false, setup: [], wait_cycle: text };
  const shown = h("div", {}, banners()).all().filter((node) => node.attrs.role === "status");
  assert.equal(shown.length, 1);
  assert.equal(shown[0].textContent.replace(AGO, ""), text);
  assert.ok(shown[0].classList.contains("notice-warning"));
  ui.status = { ...status, paused: false, setup: [], wait_cycle: "" };
  assert.equal(h("div", {}, banners()).all().filter((node) => node.attrs.role === "status").length, 0);
});

// Records the POSTs a test's clicks send, besides settings and pause.
function recordPosts() {
  const sent = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    if (opts.method === "POST" && url.startsWith("/api/worker/")) {
      sent.push({ url, body: JSON.parse(opts.body) });
      return { ok: true, status: 202, text: async () => "{}" };
    }
    return real(url, opts);
  };
  return { sent, restore: () => { globalThis.fetch = real; } };
}

test("a remote agent worker that is down says when it tries again, with Retry now or the way to Settings", async () => {
  const soon = new Date(Date.now() + 20000).toISOString();
  const worker = { issue: "", log: [] };
  const down = (reason, error) => ({ role: "agent", label: "agent worker on build@box", kind: "down", error, retry_at: soon, reason });
  ui.status = { ...status, paused: false, worker: { ...worker, problems: [down("unreachable", "Cannot reach build@box over ssh (Connection refused). Check worker_host in factory.json and that the host is up.")] } };
  const posts = recordPosts();
  try {
    const wrap = h("div", {}, banners());
    const [banner] = wrap.all().filter((node) => node.attrs.role === "status");
    assert.match(banner.textContent, /^Cannot reach build@box over ssh \(Connection refused\)\. Check worker_host in factory\.json and that the host is up\. Agent work waits until it starts; the factory tries again in under a minute\.[^]*Retry now/);
    assert.doesNotMatch(banner.textContent, /every minute/);
    buttonsNamed(banner, "Retry now")[0].click();
    await flush();
    assert.deepEqual(posts.sent, [{ url: "/api/worker/retry", body: {} }]);
  } finally {
    posts.restore();
  }

  ui.status = { ...status, paused: false, worker: { ...worker, problems: [down("untrusted", "The host key of box is not accepted yet. Compare SHA256:abc with the host's own fingerprint, then accept it in Settings.")] } };
  const [untrusted] = h("div", {}, banners()).all().filter((node) => node.attrs.role === "status");
  assert.equal(buttonsNamed(untrusted, "Retry now").length, 0, "one action: the key is accepted in Settings");
  assert.equal(untrusted.all().find((node) => node.tag === "a")?.attrs.href, "#/settings");
});

test("Settings shows the remote worker host and accepts its host key after a confirmation", async () => {
  const remote = { host: "build@box", ssh: ["-p", "2222"], settings_error: "", key: { accepted: "", offered: "SHA256:offeredkey" }, state: "untrusted" };
  Object.assign(status, { isolation: "docker", paused: false, worker_remote: remote });
  const posts = recordPosts();
  try {
    forgetSignature();
    await settingsView();
    let text = view.textContent;
    assert.match(text, /Agents run in a container on build@box with the repository mounted read-only\./);
    assert.match(text, /Worker hostbuild@box ssh -p 2222/);
    assert.match(text, /Host keySHA256:offeredkey Accept/);
    assert.match(text, /SSH workers are experimental/);
    confirmed = false;
    buttonsNamed(view, "Accept")[0].click();
    await flush();
    assert.equal(posts.sent.length, 0, "a declined confirmation sends nothing");
    confirmed = true;
    buttonsNamed(view, "Accept")[0].click();
    await flush();
    assert.deepEqual(posts.sent, [{ url: "/api/worker/trust", body: { fingerprint: "SHA256:offeredkey" } }]);

    status.worker_remote = { ...remote, key: { accepted: "SHA256:offeredkey", offered: "" }, state: "up" };
    status.isolation = "host";
    forgetSignature();
    await settingsView();
    text = view.textContent;
    assert.match(text, /Agents run on build@box as its ssh user, with no sandbox\./);
    assert.match(text, /Host keySHA256:offeredkey Accepted/);
    assert.equal(buttonsNamed(view, "Accept").length, 0);
  } finally {
    posts.restore();
    delete status.worker_remote;
    status.isolation = "docker";
  }
});

test("a Settings slider saves once after the last move, or at once on blur", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls = [];
  const range = slider(5, (value) => calls.push(value)).querySelector("input");
  const move = (value) => { range.value = String(value); range.dispatchEvent({ type: "change", target: range }); };
  move(6); move(7); move(8);
  t.mock.timers.tick(599);
  assert.deepEqual(calls, [], "nothing saved before the delay");
  t.mock.timers.tick(1);
  assert.deepEqual(calls, [8], "rapid moves save once, with the final value");
  move(3);
  t.mock.timers.tick(600);
  assert.deepEqual(calls, [8, 3], "a single move saves after the delay");
  move(9);
  range.dispatchEvent({ type: "blur", target: range });
  assert.deepEqual(calls, [8, 3, 9], "blur saves at once");
  t.mock.timers.tick(600);
  assert.deepEqual(calls, [8, 3, 9], "and the timer does not save again");
});

test("the release notice, the errors and the warnings are all shown, none folded", async () => {
  const update = { version: "0.2.0", current: "0.1.0", url: "https://github.com/jaiphlang/factory/releases/tag/v0.2.0", notes: "- Faster.", can_update: true, blocker: null, note: "", summary: "", manual_steps: [], waiting: null };
  const withUpdate = { ...status, paused: true, setup: [{ text: "No check command is set." }], last_error: "tick failed", update };
  ui.status = withUpdate;
  const wrap = h("div", {}, banners());
  const kids = wrap.children;
  assert.equal(kids.length, 4, "no notice is folded");
  const release = kids.find((node) => node.classList.contains("release"));
  assert.match(release.textContent, /A new version of the factory is available\./);
  assert.ok(kids.some((node) => /tick failed/.test(node.textContent)));
  assert.ok(kids.some((node) => /The factory is paused/.test(node.textContent)));
  assert.ok(kids.some((node) => /No check command is set\./.test(node.textContent)));
  assert.equal(buttonsNamed(release, "Update").length, 1);
  assert.match(release.textContent, /What's new.*Version 0\.2\.0, this factory runs 0\.1\.0\..*- Faster\./);

  ui.status = { ...status, update };
  assert.equal(h("div", {}, banners()).children.length, 1, "alone, it is the only banner");

  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    sent.push(url);
    return url.startsWith("/api/update") ? { ok: true, status: 200, text: async () => "{}" } : realFetch(url, opts);
  };
  try {
    buttonsNamed(h("div", {}, banners()), "Update")[0].click();
    await flush();
    ui.status = { ...status, update: { ...update, waiting: { since: "2026-01-01T00:00:00Z" } } };
    const waiting = h("div", {}, banners());
    assert.match(waiting.textContent, /waits for running work to finish; nothing new starts until then/);
    assert.equal(buttonsNamed(waiting, "Update").length, 0);
    buttonsNamed(waiting, "Cancel update")[0].click();
    await flush();
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.deepEqual(sent.filter((url) => url.startsWith("/api/update")), ["/api/update", "/api/update/cancel"]);

  ui.status = { ...status, update: { ...update, can_update: false, blocker: "This install follows a branch, not a release, so update it with git." } };
  const notice = h("div", {}, banners());
  assert.equal(buttonsNamed(notice, "Update").length, 0, "no Update when it is off; the reason is said instead");
  assert.match(notice.textContent, /follows a branch/);
  ui.status = status;
});

test("the watchdog notice can be dismissed, stays gone, and a newer one shows again", () => {
  const entry = (text, at) => ({ at, by: "doctor", issue: "I-0007", text });
  const now = Date.now();
  const older = entry("Ran over budget.", new Date(now - 60000).toISOString());
  ui.status = { ...status, paused: true, health: { findings: [], idle: null, pause: null, interventions: [older] } };
  assert.equal(h("div", {}, banners()).children.length, 2, "the notice shows with the paused banner");
  const before = h("div", {}, banners());
  buttonsNamed(before, "Dismiss")[0].click();
  const after = h("div", {}, banners());
  assert.equal(after.children.length, 1, "the dismissed notice is gone");
  assert.doesNotMatch(after.textContent, /Ran over budget/);
  assert.ok(stored["jaiph-dismissed-notice"], "remembered in this browser");
  const newer = entry("Stopped another run.", new Date(now - 1000).toISOString());
  ui.status = { ...ui.status, health: { findings: [], idle: null, pause: null, interventions: [newer, older] } };
  assert.match(h("div", {}, banners()).textContent, /Stopped another run\./);
  delete stored["jaiph-dismissed-notice"];
  ui.status = status;
});

test("on a page without the flow widget the notices are the first content of the page", async () => {
  status.paused = true;
  forgetSignature();
  try { await settingsView(); } finally { status.paused = false; }
  const kids = view.children.filter((node) => node.tag);
  assert.match(kids[0].textContent, /The factory is paused/, "the notice comes first, before the page head");
  assert.equal(kids[1].className, "head");
});

test("the sync-error notice shows since when the error began, not the latest attempt", () => {
  ui.status = { ...status, clone: { ...status.clone, sync_error: "conflict in a.txt", sync: { at: "2026-05-01T09:30:00.000Z", since: "2026-05-01T06:49:00.000Z", ok: false } } };
  const shown = h("div", {}, banners());
  const text = shown.textContent;
  const start = new Date("2026-05-01T06:49:00.000Z");
  const hhmm = `${String(start.getHours()).padStart(2, "0")}:${String(start.getMinutes()).padStart(2, "0")}`;
  assert.equal(shown.all().find((node) => /notice-time/.test(node.className)).attrs.title.slice(11), hhmm);
  ui.status = status;
});
