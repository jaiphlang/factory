// Floor and Settings share one Usage panel. Cursor
// success copy is "logged in", never the env key that made the check.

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
const root = new Element("html");
globalThis.Node = FakeNode;
globalThis.document = {
  documentElement: root,
  createElement: (tag) => new Element(tag),
  createElementNS: (ns, tag) => new Element(tag),
  createTextNode: (text) => new Text(text),
  getElementById: (id) => slots[id] ?? null,
  activeElement: null,
};
globalThis.window = { scrollY: 0, scrollTo() {} };
globalThis.location = { hash: "#/" };
globalThis.localStorage = { getItem: () => null, setItem() {} };

const usage = {
  enabled: true,
  state: "ok",
  last: {
    at: new Date().toISOString(),
    tiers: { deep: "cursor:grok-4.7", quick: "cursor:grok-4.6" },
    why: "Claude is at 98% (limit 90%)",
    readings: {
      claude: { logged_in: true, quota: { session: 8, week: 98 } },
      cursor: { logged_in: true, quota: {}, via: "CURSOR_API_KEY" },
    },
  },
};

const status = {
  counts: {},
  needs_you: [],
  in_flight: [],
  policy: {
    max_parallel_builds: 1, risk_threshold: 5, auto_land: "low", auto_land_max_lines: 200,
    usage_gate: true, max_review_fixes: 2, max_runs_per_day: 512,
  },
  budget: { used: 53, limit: 512, exhausted: false },
  usage,
  clone: { workspace: "/repo", path: "/clone", ahead: 0 },
  base_branch: "main",
  paused: false,
  setup: [],
  last_error: null,
  isolation: "docker",
  worker_image: "jaiph-factory/worker:latest",
  worker_image_saved: "",
  worker_image_next: "jaiph-factory/worker:latest",
  restartable: true,
  demo: true,
  agent: { ok: true, at: new Date().toISOString() },
  check: "npm test",
  context: [],
  ledger: "/ledger",
  drop_folder: "/drop",
  config_file: "/config",
  project: "demo",
};

let events = [];

globalThis.fetch = async (url) => {
  const body = url === "/api/issues" ? { issues: [] }
    : url === "/api/activity" ? { events }
    : url === "/api/status" ? status
    : {};
  return { ok: true, status: 200, text: async () => JSON.stringify(body) };
};

const { usagePanel, floorView } = await import("../web/views/floor.js");
const { settingsView } = await import("../web/views/settings.js");
const { forgetSignature, hooks, ui, view } = await import("../web/lib/state.js");
const { h } = await import("../web/lib/dom.js");
const { activityEvents: activityFromStore } = await import("../server/http/control.mjs");

const textOf = (nodes) => h("div", {}, nodes).textContent;

const rows = (node) => node.querySelectorAll("dt").map((dt) => [dt.textContent, dt.nextElementSibling.textContent]);

test("usagePanel has Agent runs, Capacity and Usage as sibling rows, and never prints the env key", () => {
  const panel = usagePanel(status);
  assert.deepEqual(rows(panel).map(([label]) => label), ["Agent runs", "Capacity", "Usage"]);
  const text = panel.textContent;
  assert.match(text, /53 of 512 in the last 24 hours/);
  assert.match(text, /Deep: cursor grok-4\.7/);
  assert.match(text, /Cursor logged in/);
  assert.match(text, /Check again/);
  const detail = panel.querySelectorAll("div").find((d) => d.className.includes("usage-detail"));
  assert.ok(detail.children.some((c) => c.tag === "br"));
  assert.match(detail.textContent, /logged inread just now · Check again/);
  assert.match(text, /Claude is at 98%/);
  assert.doesNotMatch(text, /CURSOR_API_KEY/);
  assert.doesNotMatch(text, /logged in \(/);
});

test("the Floor lists a gate that is looser on this machine", async () => {
  status.loose = ["highest risk accepted without you", "landing without you"];
  forgetSignature();
  try {
    await floorView();
    assert.match(view.textContent, /Overridden on this machine: highest risk accepted without you, landing without you/);
    assert.match(view.textContent, /Landing is looser than the repository\. Reset in Settings\./);
  } finally {
    delete status.loose;
  }
});

test("usagePanel falls back in Capacity and Usage when the check is off or not run", () => {
  for (const [u, fallback] of [[{ enabled: false }, /Check off/], [{ enabled: true }, /not checked yet/]]) {
    const r = rows(usagePanel({ ...status, usage: u }));
    assert.deepEqual(r.map(([label]) => label), ["Agent runs", "Capacity", "Usage"]);
    assert.match(r[1][1], fallback);
    assert.match(r[2][1], fallback);
  }
});

for (const [name, render] of [["Floor", floorView], ["Settings", settingsView]]) {
  test(`${name} shows the same Usage panel`, async () => {
    forgetSignature();
    await render();
    const text = view.textContent;
    assert.deepEqual(rows(view).map(([label]) => label).filter((l) => ["Agent runs", "Capacity", "Usage"].includes(l)), ["Agent runs", "Capacity", "Usage"]);
    assert.match(text, /53 of 512 in the last 24 hours/);
    assert.match(text, /Deep: cursor grok-4\.7/);
    assert.match(text, /Claude is at 98% \(limit 90%\)/);
    assert.match(text, /Check again/);
    assert.doesNotMatch(text, /Check now/);
    assert.doesNotMatch(text, /CURSOR_API_KEY/);
    // The worker image in use needs no restart: no notice beside Usage.
    assert.doesNotMatch(text, /until the factory restarts/);
  });
}

test("Floor activity shows two lines for issue events and plain events", async () => {
  events = [
    { issue: "I-0001", title: "Adapt the workflows", text: "retry", by: "human", at: new Date().toISOString() },
    { text: "paused", by: "human", at: new Date().toISOString() },
  ];
  forgetSignature();
  await floorView();
  events = [];
  const [issue, plain] = view.querySelectorAll("li");
  const id = issue.querySelector("a");
  assert.equal(id.attrs.href, "#/issue/I-0001");
  assert.equal(id.textContent, "I-0001");
  assert.equal(id.className, "id");
  const title = issue.querySelectorAll("span").find((s) => s.className.includes("feed-title"));
  assert.equal(title.textContent, "Adapt the workflows");
  assert.match(title.nextElementSibling.textContent, /^retry · human · /);
  assert.equal(plain.querySelector("a"), null);
  const meta = plain.querySelectorAll("span").find((s) => s.className.includes("feed-meta"));
  assert.match(meta.textContent, /^human · /);
  assert.match(plain.textContent, /^paused/);
});

test("Floor activity puts a recorded tag in the id column and keeps legacy rows aligned", async () => {
  const at = new Date().toISOString();
  events = [
    { text: "integrated I-0380: landed I-0380", by: "factory", at, tag: "Integrate" },
    { text: "started gitlab-issues (hourly)", by: "cron", at, tag: "gitlab-issues" },
    { text: "old row", by: "factory", at },
  ];
  forgetSignature();
  await floorView();
  events = [];
  const rows = view.querySelectorAll("li");
  assert.deepEqual(rows.map((row) => row.querySelector("span").textContent), ["integrate", "gitlab-issues", ""]);
  for (const row of rows) assert.equal(row.querySelector("span").className, "id");
  assert.equal(rows[2].children.length, 2);
});

const activityEvents = (n) => Array.from({ length: n }, (_, i) => ({
  issue: `I-${String(i + 1).padStart(4, "0")}`, title: `Event ${i + 1}`, text: "updated", by: "factory", at: new Date().toISOString(),
}));
const activityFeed = () => view.querySelectorAll("ul").find((ul) => ul.className.split(/\s+/).includes("activity"));
const loadMore = () => view.querySelectorAll("button").find((button) => button.textContent === "Load more");

test("Floor Activity shows at most 10 events and no Load more when that is all", async () => {
  events = activityEvents(10);
  delete ui.activityLimit;
  forgetSignature();
  await floorView();
  events = [];
  assert.equal(activityFeed().querySelectorAll("li").length, 10);
  assert.equal(loadMore(), undefined);
});

test("Floor Activity shows a link-style Load more when more than 10 events exist, and each click reveals 10 more", async () => {
  events = activityEvents(21);
  delete ui.activityLimit;
  let pending;
  const previous = hooks.refresh;
  hooks.refresh = () => { pending = floorView(); };
  forgetSignature();
  await floorView();
  assert.equal(activityFeed().querySelectorAll("li").length, 10);
  const link = loadMore();
  assert.ok(link);
  assert.ok(link.className.split(/\s+/).includes("link"));
  assert.equal(link.className.split(/\s+/).includes("small"), false);
  assert.equal(link.textContent, "Load more");
  assert.ok(link.parent.className.split(/\s+/).includes("feed-more"));
  link.dispatchEvent({ type: "click" });
  await pending;
  assert.equal(activityFeed().querySelectorAll("li").length, 20);
  assert.ok(loadMore());
  loadMore().dispatchEvent({ type: "click" });
  await pending;
  assert.equal(activityFeed().querySelectorAll("li").length, 21);
  assert.equal(loadMore(), undefined);
  hooks.refresh = previous;
  delete ui.activityLimit;
  events = [];
});

test("Settings shows Health: findings, interventions and the idle reason; a banner names the latest", async () => {
  const at = new Date().toISOString();
  status.health = {
    findings: [{ type: "stalled", text: "build run 3f2a9c1e has had no output for 12 minutes.", since: at }],
    interventions: [{ at, by: "doctor", issue: "I-0007", text: "Dr. Watson killed a hung process of build run 3f2a9c1e." }],
    idle: { code: "paused", text: "The factory is paused." },
  };
  forgetSignature();
  await settingsView();
  delete status.health;
  const text = view.textContent;
  assert.match(text, /Health/);
  assert.match(text, /Dr\. Watson, an agent that diagnoses hung runs/);
  assert.match(text, /no output for 12 minutes/);
  assert.match(text, /The factory is paused\./);
  assert.equal(text.match(/killed a hung process/g).length, 2, "panel and banner");
  assert.ok(view.querySelectorAll("a").some((a) => a.getAttribute("href") === "#/issue/I-0007"));
  assert.doesNotMatch(text, /machine asleep/);
});

test("Settings Health says when the machine slept and when stall checks resume", async () => {
  const health = { findings: [], interventions: [], idle: null };
  const time = (ms) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const during = Date.now() + 3 * 60000;
  status.health = { ...health, pause: { start: new Date(during - 60 * 60000).toISOString(), minutes: 52, grace_end: new Date(during).toISOString() } };
  forgetSignature();
  await settingsView();
  assert.match(view.textContent, new RegExp(`paused for 52 minutes \\(machine asleep\\); stall checks resume at ${time(during)}`));
  const after = Date.now() - 3 * 60000;
  status.health = { ...health, pause: { start: new Date(after - 60 * 60000).toISOString(), minutes: 52, grace_end: new Date(after).toISOString() } };
  forgetSignature();
  await settingsView();
  delete status.health;
  assert.match(view.textContent, new RegExp(`paused for 52 minutes \\(machine asleep\\); stall checks resumed at ${time(after)}`));
});

test("a sync that stopped shows one banner with Try again, and it clears once the sync goes through", async () => {
  const original = { ...status.clone };
  const show = async () => {
    forgetSignature();
    await floorView();
    return view;
  };
  status.clone = { ...original, sync_error: "abc (Landed I-0001) conflicts in a.txt, and it could not be resolved." };
  let page = await show();
  const banner = page.all().find((node) => node.className === "notice notice-error");
  assert.match(banner.textContent, /could not take the new commits from your .*conflicts in a\.txt/);
  assert.equal(banner.querySelector("button").textContent, "Try again");
  assert.equal(page.textContent.includes("unblock merging"), false, "no approval banner: no conflict issue");
  status.clone = { ...original, sync_error: "" };
  page = await show();
  assert.equal(page.all().some((node) => node.className === "notice notice-error" && /could not take/.test(node.textContent)), false);
  status.clone = original;
});

test("capacity messages are calm: one reason, a grey on-hold tag, one fallback line", async () => {
  const held = (cursor, why = "Claude is at 91% (limit 90%)") => ({
    ...status,
    usage: { enabled: true, state: "holding", next_check_at: new Date(Date.now() + 200000).toISOString(), last: { at: new Date().toISOString(), tiers: { deep: "" }, why, readings: { claude: { logged_in: true, quota: { session: 91, week: 5 }, session_resets: "Nov 24 at 5:29pm (Europe/Warsaw)" }, cursor } } },
  });
  const cursorOff = { logged_in: false, quota: {}, error: "Run cursor-agent login: not logged in" };
  const panel = usagePanel(held(cursorOff));
  assert.match(panel.textContent, /Deep: on hold/);
  assert.ok(panel.all().some((n) => n.className.trim() === "chip" && /On hold|on hold/.test(n.textContent)));
  assert.equal(panel.textContent.match(/Claude is at 91%/g).length, 1);
  assert.equal(panel.textContent.match(/No fallback provider configured\./g).length, 1);
  assert.doesNotMatch(panel.textContent, /cursor-agent|not logged in/);
  assert.ok(panel.all().some((n) => n.className === "usage-warn" && /Claude is at 91%/.test(n.textContent)));

  const quota = usagePanel(held(cursorOff, ""));
  assert.doesNotMatch(quota.textContent, /No fallback/);
  assert.doesNotMatch(usagePanel(held({ logged_in: true, quota: {} })).textContent, /No fallback/);

  const original = globalThis.fetch;
  const { banners } = await import("../web/views/chrome.js");
  const { ui } = await import("../web/lib/state.js");
  ui.status = held(cursorOff);
  const text = h("div", {}, banners()).all().find((n) => /Waiting for agent capacity/.test(n.textContent) && n.className === "notice notice-warning").children[0].textContent
    + h("div", {}, banners()).all().find((n) => n.className === "notice notice-warning").children.slice(1).map((c) => c.textContent).join("");
  assert.match(text, /^Waiting for agent capacity: Claude is at 91% \(limit 90%\)\. Runs in flight finish; no new agent work starts\. Next check in 3m\. Claude's session resets Nov 24 at 5:29pm \(Europe\/Warsaw\)\. No fallback provider configured\./);
  assert.doesNotMatch(text, /cursor-agent|not logged in/);
  globalThis.fetch = original;
});

const activityStore = (issues) => ({ listIssues: () => issues, dispatches: () => [], state: {} });
const settleHistory = [
  { at: "2026-01-01T00:00:01Z", by: "triage", field: "risk", from: "", to: "7", note: "risk  → 7" },
  { at: "2026-01-01T00:00:01Z", by: "triage", field: "tier", from: "", to: "quick", note: "tier  → quick" },
  { at: "2026-01-01T00:00:01Z", by: "triage", field: "effort", from: "", to: "medium", note: "effort  → medium" },
  { at: "2026-01-01T00:00:02Z", by: "agent", from: "triaging", to: "plan_review", note: "planned; plan needs approval (risk 7)" },
  { at: "2026-01-01T00:00:03Z", by: "human", from: "plan_review", to: "ready", note: "plan approved" },
];

test("Floor Activity shows one row for a triage settle and keeps plan approved separate", async () => {
  events = activityFromStore({ store: activityStore([{ id: "I-0331", title: "Fix macOS failures blocking the real check", history: settleHistory }]) });
  delete ui.activityLimit;
  forgetSignature();
  await floorView();
  events = [];
  const rows = activityFeed().querySelectorAll("li");
  assert.equal(rows.length, 2);
  assert.match(rows[0].textContent, /plan approved · human · /);
  assert.match(rows[1].textContent, /planned; plan needs approval · risk 7 · quick tier · medium effort · agent · /);
  assert.doesNotMatch(rows[1].textContent, /\(risk/);
  assert.ok(rows[1].textContent.includes("Fix macOS failures blocking the real check"));
});

test("Floor Activity Load more counts a grouped settle as one row", async () => {
  const others = Array.from({ length: 9 }, (_, i) => ({
    id: `I-${String(i + 1).padStart(4, "0")}`,
    title: `Other ${i + 1}`,
    history: [{ at: `2026-01-01T00:00:${String(10 + i).padStart(2, "0")}Z`, by: "factory", from: "", to: "queued", note: "created from factory" }],
  }));
  events = activityFromStore({
    store: activityStore([...others, { id: "I-0331", title: "Fix macOS failures blocking the real check", history: settleHistory.slice(0, 4) }]),
  });
  delete ui.activityLimit;
  forgetSignature();
  await floorView();
  events = [];
  assert.equal(activityFeed().querySelectorAll("li").length, 10);
  assert.equal(loadMore(), undefined);
  assert.match(activityFeed().textContent, /planned; plan needs approval · risk 7 · quick tier · medium effort · agent/);
});

test("the worker-down idle line and a warning banner are one plain notice, above Needs you", async () => {
  const saved = { idle: status.idle, paused: status.paused, worker: status.worker };
  status.idle = { code: "worker_down", text: "The agent worker could not start. Agent work waits until it starts." };
  status.paused = true;
  forgetSignature();
  await floorView();
  const notices = view.all().filter((node) => node.className.startsWith("notice "));
  const down = notices.find((node) => /agent worker could not start/.test(node.textContent));
  const warn = notices.find((node) => /The factory is paused/.test(node.textContent));
  assert.equal(down.className, "notice notice-error", "worker down is an error, not violet");
  assert.equal(warn.className, "notice notice-warning");
  const column = down.parent;
  const within = (node) => { for (let up = node.parent; up; up = up.parent) if (up === column) return true; return false; };
  assert.ok(within(warn), "same column (the warning waits behind the error's fold)");
  const needs = column.children.find((node) => node.tag === "section" && /Needs you/.test(node.textContent));
  assert.ok(column.children.indexOf(down) < column.children.indexOf(needs));
  assert.doesNotMatch(view.textContent.match(/Running now[^]*/)?.[0] ?? "", /could not start/, "Running now does not repeat it");
  Object.assign(status, saved);
});

test("the worker_down idle notice stays hidden while the worker banner shows, and the notice row wraps", async () => {
  const saved = { idle: status.idle, paused: status.paused, worker: status.worker };
  status.idle = { code: "worker_down", text: "The agent worker could not start. Agent work waits until it starts." };
  status.paused = false;
  status.worker = { ...(status.worker ?? {}), log: [], problems: [{ kind: "down", role: "agent" }] };
  forgetSignature();
  await floorView();
  const notices = view.all().filter((node) => node.className.startsWith("notice "));
  assert.equal(notices.filter((node) => /could not start/.test(node.textContent)).length, 0, "idle notice hidden");
  assert.equal(notices.filter((node) => /Unknown error: the agent worker \(container\) is down\./.test(node.textContent)).length, 1);
  Object.assign(status, saved);
  const { readFile } = await import("node:fs/promises");
  const css = await readFile(new URL("../web/styles.css", import.meta.url), "utf8");
  const at = css.indexOf("\n.notice {");
  assert.match(css.slice(at, css.indexOf("}", at)), /flex-wrap: wrap/, "details drop to their own line, not squeeze the text");
});

test("a notice is a box coloured by severity, its text on one line until opened", async () => {
  const { readFile } = await import("node:fs/promises");
  const css = await readFile(new URL("../web/styles.css", import.meta.url), "utf8");
  const rule = (selector) => {
    const at = css.indexOf(`\n${selector} {`);
    assert.ok(at >= 0, selector);
    return css.slice(at, css.indexOf("}", at));
  };
  assert.match(rule(".notice"), /border: 1px solid/);
  assert.match(rule(".notice"), /background:/);
  assert.match(rule(".notice > .notice-text"), /white-space: nowrap/);
  assert.match(rule(".notice > .notice-text"), /text-overflow: ellipsis/);
  assert.match(rule(".notice.open > .notice-text"), /white-space: normal/);
  assert.match(rule(".notice-error"), /var\(--notice-error-bg\)/);
  assert.match(rule(".notice-warning"), /var\(--notice-warning-bg\)/);
  for (const block of [css.match(/:root \{([\s\S]*?)\n\}/)[1], css.match(/\[data-theme="dark"\] \{([\s\S]*?)\n\}/)[1]]) {
    for (const level of ["error", "warning", "info"]) for (const part of ["bg", "line", "ink"]) assert.match(block, new RegExp(`--notice-${level}-${part}: var\\(--uchu-[a-z]+-\\d\\);`), `${level} ${part}`);
  }
  assert.doesNotMatch(css, /\.banner\b/);
  assert.doesNotMatch(css, /\.notice[^{]*\.phase-|\.notice[^{]*violet|\.notice[^{]*purple/);
});

test("a notice keeps its text in .notice-text and its buttons after it", async () => {
  const { notice, h: make } = await import("../web/lib/dom.js");
  const button = make("button", { class: "link" }, "Dismiss");
  const box = notice("error", "A long message that does not fit on one line", button);
  const [text, tail] = box.children;
  assert.match(String(text.className), /notice-text/);
  assert.equal(text.textContent, "A long message that does not fit on one line just now");
  assert.equal(tail, button);
});

test("an event notice shows how long ago, with the exact time as its title, and is gone after the expiry", async () => {
  const { notice, NOTICE_EXPIRY_MS, exactTime, h: make } = await import("../web/lib/dom.js");
  const real = Date.now;
  const at = new Date(real() - 7 * 60000).toISOString();
  try {
    const shown = notice({ severity: "info", at, kind: "event" }, "Stopped a run.", make("button", { class: "link" }, "Dismiss"));
    const stamp = shown.children[0].all().find((node) => node.tag === "span" && /notice-time/.test(node.className));
    assert.equal(stamp.textContent.trim(), "7 min ago");
    assert.equal(stamp.attrs.title, exactTime(at));
    assert.match(stamp.attrs.title, /^\d{4}-\d\d-\d\d \d\d:\d\d$/);
    assert.equal(shown.children[0].children.at(-1), stamp, "the time follows the text, before the buttons");
    assert.equal(shown.children[1].tag, "button");
    assert.equal(NOTICE_EXPIRY_MS, 10 * 60000);
    const young = new Date(real() - 2 * 60000).toISOString();
    assert.ok(notice({ severity: "info", at: young, kind: "event" }, "Younger than ten minutes."));
    Date.now = () => real() + 4 * 60000;
    assert.equal(notice({ severity: "info", at, kind: "event" }, "Stopped a run."), null, "gone after the expiry");
    assert.ok(notice({ severity: "info", at, kind: "event", holds: true }, "Still true."), "kept while its condition holds");
    for (const severity of ["warning", "error"]) assert.ok(notice({ severity, at, kind: "event" }, "Stays."), `${severity} never expires`);
    Date.now = () => real() + 24 * 3600000;
    assert.equal(notice({ severity: "info", at: young, kind: "event" }, "Later."), null, "a fake clock a day on");
    assert.ok(notice({ severity: "error", at, kind: "event" }, "Still here a day on."));
  } finally {
    Date.now = real;
  }
});

test("a condition notice shows how long ago and stays however old it is", async () => {
  const { notice, exactTime } = await import("../web/lib/dom.js");
  const real = Date.now;
  const at = new Date(real() - 5 * 3600000).toISOString();
  const shown = notice({ severity: "error", at, kind: "condition" }, "Docker is not responding");
  assert.equal(shown.textContent, "Docker is not responding 5 h ago");
  assert.equal(shown.all().find((node) => /notice-time/.test(node.className)).attrs.title, exactTime(at));
});

test("worker down, a budget stop and asleep are all shown, oldest first", async () => {
  const { banners } = await import("../web/views/chrome.js");
  const saved = { health: status.health, worker: status.worker, paused: status.paused };
  const now = Date.now();
  const at = (minutes) => new Date(now - minutes * 60000).toISOString();
  status.paused = false;
  status.worker = { issue: "", log: [], problems: [{ role: "agent", label: "agent worker", kind: "down", error: "The worker image x is not on this machine.", since: at(3) }] };
  const stop = { at: at(2), by: "watchdog", text: "The build run ran over its 30-minute budget, so the factory stopped it.", level: "warning" };
  const slept = { at: at(1), by: "watchdog", text: "The machine was asleep or paused for 52 minutes, so the watchdog resumes later.", level: "info" };
  status.health = { findings: [], idle: null, pause: null, interventions: [slept, stop] };
  ui.status = status;
  assert.deepEqual(banners().map((node) => node.className), ["notice notice-error", "notice notice-info"], "oldest first: worker down, then asleep");
  status.health.interventions = [stop];
  const all = banners();
  assert.deepEqual(all.map((node) => node.className), ["notice notice-error", "notice notice-warning"]);
  assert.match(all[0].textContent, /3 min ago/);
  assert.match(all[1].textContent, /2 min ago/);
  Object.assign(status, saved);
});

test("with an info, an error and a warning notice, none is folded and they follow the flow on the Floor", async () => {
  const saved = { health: status.health, paused: status.paused, idle: status.idle, worker: status.worker };
  status.paused = true;
  status.idle = null;
  status.worker = { issue: "", log: [], problems: [{ role: "agent", label: "agent worker", kind: "down", error: "The worker image x is not on this machine.", since: new Date().toISOString() }] };
  status.health = { findings: [], idle: null, pause: null, interventions: [{ at: new Date().toISOString(), by: "watchdog", text: "The machine was asleep or paused.", level: "info" }] };
  forgetSignature();
  await floorView();
  const left = view.all().find((node) => node.className === "stack");
  const kids = left.children;
  assert.deepEqual(kids.slice(0, 3).map((node) => node.className).sort(), ["notice notice-error", "notice notice-info", "notice notice-warning"]);
  assert.match(kids[3].textContent, /Needs you/);
  const flow = view.children[0];
  assert.equal(flow.tag, "section", "the flow stays first");
  assert.match(view.textContent.match(/Running now[^]*/)[0], /Nothing is running\./);
  assert.doesNotMatch(view.textContent.match(/Running now[^]*/)[0], /could not start|worker image/);
  Object.assign(status, saved);
});
