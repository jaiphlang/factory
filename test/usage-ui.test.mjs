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
      claude: { session: 8, week: 98 },
      cursor: { ok: true, via: "CURSOR_API_KEY" },
    },
  },
};

const status = {
  counts: {},
  needs_you: [],
  in_flight: [],
  policy: {
    max_parallel_builds: 1, risk_threshold: 5, auto_merge: "low", auto_merge_max_lines: 200,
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

const textOf = (nodes) => h("div", {}, nodes).textContent;

const rows = (node) => node.querySelectorAll("dt").map((dt) => [dt.textContent, dt.nextElementSibling.textContent]);

test("usagePanel has Agent runs, Capacity and Usage as sibling rows, and never prints the env key", () => {
  const panel = usagePanel(status);
  assert.deepEqual(rows(panel).map(([label]) => label), ["Agent runs", "Capacity", "Usage"]);
  const text = panel.textContent;
  assert.match(text, /53 of 512 in the last 24 hours/);
  assert.match(text, /deep: cursor grok-4\.7/);
  assert.match(text, /Cursor logged in/);
  assert.match(text, /Check again/);
  const detail = panel.querySelectorAll("div").find((d) => d.className.includes("usage-detail"));
  assert.ok(detail.children.some((c) => c.tag === "br"));
  assert.match(detail.textContent, /logged inread just now · Check again/);
  assert.match(text, /Claude is at 98%/);
  assert.doesNotMatch(text, /CURSOR_API_KEY/);
  assert.doesNotMatch(text, /logged in \(/);
});

test("usagePanel falls back in Capacity and Usage when the check is off or not run", () => {
  for (const [u, fallback] of [[{ enabled: false }, /check off/], [{ enabled: true }, /not checked yet/]]) {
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
    assert.match(text, /deep: cursor grok-4\.7/);
    assert.match(text, /Claude is at 98% \(limit 90%\)/);
    assert.match(text, /Check again/);
    assert.doesNotMatch(text, /Check now/);
    assert.doesNotMatch(text, /CURSOR_API_KEY/);
    // The worker image in use needs no restart: no notice beside Usage.
    assert.doesNotMatch(text, /until the factory restarts/);
  });
}

test("Floor activity shows an issue event on two lines and a plain event on one", async () => {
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
  assert.match(plain.textContent, /^paused · human · /);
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

test("Landed work shows a plural-aware chip and the landed issues", async () => {
  const original = status.clone;
  const cases = [[0, /Landed work/, /has everything/], [1, /1 commit ahead of your main/, /I-0001\s*First/], [2, /2 commits ahead of your main/, /I-0002\s*Second/]];
  for (const [ahead, chipText, extra] of cases) {
    status.clone = { ...original, ahead, ahead_issues: ahead ? [{ id: "I-0001", title: "First" }, { id: "I-0002", title: "Second" }].slice(0, ahead === 1 ? 1 : 2) : [] };
    forgetSignature();
    await floorView();
    const text = view.textContent;
    assert.match(text, chipText);
    assert.match(text, extra);
    if (ahead) assert.equal(view.querySelector("ul").querySelector("a").getAttribute("href"), "#/issue/I-0001");
    if (!ahead) assert.doesNotMatch(text, /commits? ahead/);
    else assert.doesNotMatch(text, /git pull/);
  }
  status.clone = original;
});

test("Landed work has one Ship button, subtitled with the ship flow's description, and the code each half runs", async () => {
  const original = status.clone;
  status.clone = { ...original, ahead: 1, ahead_issues: [], ship: { def: "ship", description: "Pulls and restarts the factory." } };
  status.code = { running: "aaaaaaa1111", workflows: "bbbbbbb2222", behind: [{ sha: "c", subject: "x" }], behind_count: 1 };
  forgetSignature();
  await floorView();
  const text = view.textContent;
  const labels = [...view.querySelectorAll("button")].map((button) => button.textContent);
  assert.ok(labels.includes("Ship"));
  assert.ok(!labels.some((label) => /Pull/.test(label)), "one button: no Pull into my checkout, no Pull and restart");
  const ship = [...view.querySelectorAll("button")].find((button) => button.textContent === "Ship");
  assert.equal(ship.nextElementSibling.textContent, "Pulls and restarts the factory.");
  assert.match(text, /Factory code aaaaaaa · workflows bbbbbbb/);
  assert.match(text, /1 newer.*does not run\. It runs after you ship it and the factory restarts\./);
  assert.doesNotMatch(text, /by itself/);
  delete status.code;
  status.clone = original;
});

test("Landed work shows the last ship: shipped to a commit with the flow's steps, refused, or failed", async () => {
  const original = status.clone;
  const show = async (pull) => {
    status.clone = { ...original, ahead: 0, ahead_issues: [], pull };
    forgetSignature();
    await floorView();
    return view.textContent;
  };
  let text = await show({ at: new Date().toISOString(), ok: true, head: "abc1234def", steps: "restarted the factory" });
  assert.match(text, /shipped\s*to abc1234 /);
  assert.match(text, /restarted the factory/);
  text = await show({ at: new Date().toISOString(), ok: false, refused: true, error: "your checkout has uncommitted changes" });
  assert.match(text, /ship refused\s*your checkout has uncommitted changes/);
  const long = `${"git pull failed: ".padEnd(200, "x")}TAIL`;
  text = await show({ at: new Date().toISOString(), ok: false, refused: true, error: long });
  assert.match(text, /ship refused\s*git pull failed:/);
  assert.doesNotMatch(text, /TAIL/, "an inline refusal is two lines, not the stored git reason");
  assert.ok(view.all().some((node) => node.classList.contains("ship-lines")));
  text = await show({ at: new Date().toISOString(), ok: false, refused: false, error: "restart: no launcher" });
  assert.match(text, /ship failed\s*restart: no launcher/);
  text = await show({ at: new Date().toISOString(), ok: true, error: "", pending: true, by: "human" });
  assert.doesNotMatch(text, /shipped|refused|failed/);
  status.clone = original;
});

test("Settings shows Health: findings, interventions and the idle reason; a banner names the latest", async () => {
  const at = new Date().toISOString();
  status.health = {
    findings: [{ type: "stalled", text: "build run 3f2a9c1e has had no output for 12 minutes.", since: at }],
    interventions: [{ at, by: "doctor", issue: "I-0007", text: "The doctor killed a hung process of build run 3f2a9c1e." }],
    idle: { code: "paused", text: "The factory is paused." },
  };
  forgetSignature();
  await settingsView();
  delete status.health;
  const text = view.textContent;
  assert.match(text, /Health/);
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

test("capacity messages are calm: one reason, a hold chip, one fallback line", async () => {
  const held = (cursor, why = "Claude is at 91% (limit 90%)") => ({
    ...status,
    usage: { enabled: true, state: "holding", next_check_at: new Date(Date.now() + 200000).toISOString(), last: { at: new Date().toISOString(), tiers: { deep: "" }, why, readings: { claude: { session: 91, week: 5, session_resets: "Nov 24 at 5:29pm (Europe/Warsaw)" }, cursor } } },
  });
  const cursorOff = { ok: false, error: "Run cursor-agent login: not logged in" };
  const panel = usagePanel(held(cursorOff));
  assert.match(panel.textContent, /deep: on hold/);
  assert.ok(panel.all().some((n) => n.className === "chip hold"));
  assert.equal(panel.textContent.match(/Claude is at 91%/g).length, 1);
  assert.equal(panel.textContent.match(/No fallback provider configured\./g).length, 1);
  assert.doesNotMatch(panel.textContent, /cursor-agent|not logged in/);
  assert.ok(panel.all().some((n) => n.className === "usage-warn" && /Claude is at 91%/.test(n.textContent)));

  const quota = usagePanel(held(cursorOff, ""));
  assert.doesNotMatch(quota.textContent, /No fallback/);
  assert.doesNotMatch(usagePanel(held({ ok: true })).textContent, /No fallback/);

  const original = globalThis.fetch;
  const { banners } = await import("../web/views/chrome.js");
  const { ui } = await import("../web/lib/state.js");
  ui.status = held(cursorOff);
  const text = h("div", {}, banners()).all().find((n) => /Waiting for agent capacity/.test(n.textContent) && n.className === "banner").children[0].textContent
    + h("div", {}, banners()).all().find((n) => n.className === "banner").children.slice(1).map((c) => c.textContent).join("");
  assert.match(text, /^Waiting for agent capacity: Claude is at 91% \(limit 90%\)\. Runs in flight finish; no new agent work starts\. Next check in 3m\. Claude's session resets Nov 24 at 5:29pm \(Europe\/Warsaw\)\. No fallback provider configured\./);
  assert.doesNotMatch(text, /cursor-agent|not logged in/);
  globalThis.fetch = original;
});
