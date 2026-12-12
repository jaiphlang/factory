// The stage line New to Closed and the Ready to ship panel: one name per
// stored state, the eight stations in order, Done and Closed counts, the
// shipped mark, run tags, and the panel's parts in order for each case.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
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
  scrollIntoView(opts) { this.scrolled = opts; }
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
  getElementById: (id) => slots[id] ?? slots.view.all().find((node) => node.attrs.id === id) ?? null,
  activeElement: null,
};
globalThis.window = { scrollY: 0, scrollTo() {} };
globalThis.location = { hash: "#/" };
const stored = new Map();
globalThis.localStorage = { getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value) };

const status = {
  counts: {},
  needs_you: [],
  in_flight: [],
  policy: { max_parallel_builds: 1, min_safety: 6, auto_land: "low", auto_land_max_lines: 200, usage_gate: true, max_review_fixes: 2, max_runs_per_day: 50 },
  budget: { used: 1, limit: 50, exhausted: false },
  usage: { enabled: false, state: "", probing: false },
  clone: { workspace: "/repo", path: "/clone", ahead: 0, ahead_issues: [], ship: { def: "ship", description: "Fast-forwards your checkout" } },
  base_branch: "main",
  paused: false,
  setup: [],
};
let issues = [];

globalThis.fetch = async (url) => {
  const body = url === "/api/issues" ? { issues } : url === "/api/activity" ? { events: [] } : url === "/api/status" ? status : {};
  return { ok: true, status: 200, text: async () => JSON.stringify(body) };
};

const { floorView } = await import("../web/views/floor.js");
const { line, issueItem, issuesAt, STATIONS } = await import("../web/views/parts.js");
const { STATE, phaseOf, runTag, stageWord, statesAt } = await import("../web/lib/format.js");
const { STATION_KEYS } = await import("../web/lib/shortcuts.js");
const { STATES } = await import("../server/ledger/index.mjs");
const { forgetSignature, ui, view } = await import("../web/lib/state.js");

const base = status.clone;
async function panel(clone = {}, extra = {}) {
  status.clone = { ...base, ...clone };
  Object.assign(status, extra);
  forgetSignature();
  await floorView();
  for (const key of Object.keys(extra)) delete status[key];
  return view.all().find((node) => node.attrs.id === "ready-to-ship");
}
// The panel's parts, top to bottom: heading row (Ship in the header), summary line, list.
const parts = (node) => node.children.map((child) => child.className === "head" ? "head"
  : child.attrs.role === "status" ? "summary"
  : child.tag === "ul" ? "rows"
  : child.tag);
const chipsOf = (node) => node.all().filter((child) => child.className.startsWith("chip"));
const summaryOf = (node) => node.children.find((child) => child.attrs.role === "status");
const buttonOf = (node) => node.children[0].querySelector("button");
const rowsOf = (node) => node.querySelector("ul")?.children ?? [];
// The panel's own words, rows aside: a commit's subject is its author's.
const noJargon = (node) => assert.doesNotMatch(node.children.filter((child) => child.tag !== "ul").map((child) => child.textContent).join(" "), /clone|this process|drift/i);

const ISSUE = { id: "I-0251", title: "Replay approved patches first", commit: "aaaaaaa1111" };
const SETTINGS = { commit: "0af603b2222", subject: "Change settings: risk_threshold", label: "Settings" };
const SYNC = { commit: "5c5c5c53333", subject: "Merge your main into the factory clone, conflicts resolved", label: "Sync" };

test("every stored state has exactly one name, and at most one station", () => {
  assert.deepEqual(Object.keys(STATE).sort(), [...STATES].sort());
  for (const state of STATES) assert.equal(STATIONS.filter((station) => station.states.includes(state)).length, state === "attention" ? 0 : 1, state);
  assert.equal(STATE.merging[0], "Integrating");
  assert.equal(STATE.approved[0], "Changes approved");
  assert.equal(STATE.reverted[0], "Undone");
  assert.deepEqual(statesAt("new"), [], "new holds no issue");
  assert.deepEqual(statesAt("triage"), ["queued", "triaging", "needs_info"]);
  assert.deepEqual(statesAt("plan"), ["plan_review"]);
  assert.deepEqual(statesAt("build"), ["ready", "building", "delegated"]);
  assert.deepEqual(statesAt("review"), ["built", "reviewing", "reviewed", "review"]);
  assert.deepEqual(statesAt("integrate"), ["approved", "merging", "landing"]);
  assert.deepEqual(statesAt("done"), ["done"]);
  assert.deepEqual(statesAt("closed"), ["reverted", "rejected", "split"]);
});

test("the Floor shows the eight stations in order, New to Closed, with no Approve, Check, Land or Ship circle", async () => {
  await panel();
  const stations = view.all().filter((node) => node.className.split(" ").includes("station"));
  assert.deepEqual(stations.map((node) => node.all().find((child) => child.tag === "b").textContent), ["New", "Triage", "Plan", "Build", "Review", "Integrate", "Done", "Closed"]);
  for (const gone of ["ship", "check", "land", "approve"]) assert.ok(!stations.some((node) => node.className.split(" ").includes(gone)), gone);
  // The rule runs New to Done over eight columns; Closed stands apart.
  const css = readFileSync(new URL("../web/styles.css", import.meta.url), "utf8");
  assert.match(css, /\.line \{[^}]*repeat\(8, /);
  assert.match(css, /\.line::before \{[^}]*left: calc\(100% \/ 16\);[^}]*right: calc\(100% \* 3 \/ 16\)/);
  assert.equal(view.querySelector("h1"), null);
});

test("Needs attention sits on the line at the station it failed from, not as a muted count", async () => {
  issues = [{ id: "I-0001", title: "One", state: "attention", failed_from: "ready", created_at: "1" }];
  status.counts = { attention: 1 };
  forgetSignature();
  await floorView();
  const cell = (key) => view.all().find((node) => node.className.split(" ").includes("station") && node.className.split(" ").includes(key));
  assert.equal(cell("build").all().find((node) => node.className === "lamp").textContent, "1");
  assert.match(cell("build").className, /\bwaiting\b/);
  assert.equal(cell("triage").all().find((node) => node.className === "lamp").textContent, "0");
  assert.doesNotMatch(view.textContent, /need attention/);
  assert.equal(issuesAt(STATIONS.find((station) => station.key === "build"), issues).map((issue) => issue.id).join(), "I-0001");
  issues = [];
  delete status.counts.attention;
});

test("Done and Closed count recent issues and open their lists", () => {
  const recent = new Date().toISOString();
  const old = "2020-01-01T00:00:00.000Z";
  const list = [
    { id: "I-0001", title: "One", state: "done", created_at: "1", updated_at: recent },
    { id: "I-0002", title: "Two", state: "done", created_at: "2", updated_at: old },
    { id: "I-0003", title: "Three", state: "rejected", created_at: "3", updated_at: recent },
    { id: "I-0004", title: "Four", state: "reverted", created_at: "4", updated_at: recent },
    { id: "I-0005", title: "Five", state: "split", created_at: "5", updated_at: recent },
    { id: "I-0006", title: "Six", state: "rejected", created_at: "6", updated_at: old },
  ];
  const chart = line(list, status.policy);
  const cell = (key) => chart.children.find((node) => node.className.split(" ").includes(key));
  const done = cell("done");
  const closed = cell("closed");
  assert.equal(done.all().find((node) => node.className === "lamp").textContent, "1");
  assert.equal(done.attrs.href, "#/issues/done");
  assert.equal(issuesAt(STATIONS.find((station) => station.key === "done"), list).length, 1);
  assert.equal(closed.all().find((node) => node.className === "lamp").textContent, "3");
  assert.equal(closed.attrs.href, "#/issues/closed");
  assert.equal(issuesAt(STATIONS.find((station) => station.key === "closed"), list).length, 3);
});

test("#/ship still scrolls to Ready to ship", async () => {
  ui.shipOpened = false;
  await floorView("ship");
  const node = view.all().find((child) => child.attrs.id === "ready-to-ship");
  assert.ok(node);
  assert.equal(node.scrolled?.block, "start");
});

test("no Ship f-chord; Done and Closed keep theirs", () => {
  assert.equal(STATION_KEYS.ship, undefined);
  assert.equal(STATION_KEYS.done, "d");
  assert.equal(STATION_KEYS.closed, "o");
  const opened = STATIONS.filter((station) => station.href);
  assert.ok(!opened.some((station) => station.key === "ship"));
  assert.deepEqual(opened.filter((station) => station.key === "done" || station.key === "closed").map((station) => [station.key, STATION_KEYS[station.key], station.href]), [
    ["done", "d", "#/issues/done"],
    ["closed", "o", "#/issues/closed"],
  ]);
});

test("a shipped issue shows its mark in a list row; an unshipped landed one does not", () => {
  const done = { id: "I-0001", title: "One", state: "done", created_at: "1" };
  const marks = (row) => row.all().filter((node) => node.textContent === "Shipped" && node.className.startsWith("chip"));
  const shipped = marks(issueItem({ ...done, shipped: { commit: "abc1234def", at: "2026-11-26T11:42:00Z" } }));
  assert.equal(shipped.length, 1);
  assert.match(shipped[0].attrs.title, /abc1234/);
  assert.equal(marks(issueItem(done)).length, 0);
});

test("run tags are one lowercase stage word with no parentheses: integrate for Integrate runs, whatever label was stored", () => {
  const stages = new Set(["triage", "plan", "build", "review", "integrate", "sync"]);
  const defs = ["triage", "build", "rewire", "review", "integrate", "validate_landed", "land_merge", "review_patch", "review_merge", "check_patch"]; // stored def name
  const labels = ["integrate (batch of 3)", "merge", "check-only", "rebase", "anything"];
  for (const def of defs) {
    for (const label of labels) {
      const tag = runTag(label, def);
      assert.match(tag.text, /^[a-z]+$/, `${def} ${label}`);
      assert.ok(stages.has(tag.text), tag.text);
    }
  }
  for (const def of ["integrate", "check_patch", "review_merge"]) for (const label of labels) assert.equal(runTag(label, def).text, "integrate"); // stored def name
  assert.match(runTag("integrate (batch of 3)", "integrate").title, /batch of 3 approved patches/);
  assert.equal(runTag(undefined, "integrate"), null);
  assert.equal(phaseOf("integrate"), "integrate");
  assert.equal(stageWord("integrate"), "Integrate");
  assert.equal(stageWord("review"), "Review");
});

test("an issue commit: heading, the row, then the summary, with Ship in the header", async () => {
  const node = await panel({ ahead: 1, ahead_issues: [ISSUE] });
  assert.deepEqual(parts(node), ["head", "rows", "summary"]);
  assert.equal(node.children[0].children[0].textContent, "Ready to ship");
  assert.equal(summaryOf(node).textContent, "1 commit ahead.");
  assert.equal(chipsOf(node).length, 0);
  const [row] = rowsOf(node);
  assert.equal(row.children[0].attrs.href, "#/issue/I-0251");
  assert.equal(row.textContent, "I-0251Replay approved patches first");
  const button = buttonOf(node);
  assert.equal(button.children[0].textContent, "🚀");
  assert.equal(button.children[1].textContent, "Ship");
  assert.equal(button.attrs["aria-label"], "Ship");
  assert.equal(node.children[0].querySelector("button"), button, "the button sits in the header");
  assert.equal(node.querySelector("ul").nextElementSibling, summaryOf(node), "only the summary follows the list");
  assert.ok(!node.textContent.includes("Fast-forwards"));
  noJargon(node);
});

test("a settings commit: its short hash and subject, labelled Settings, and the button in the header", async () => {
  const node = await panel({ ahead: 1, ahead_issues: [SETTINGS] });
  assert.deepEqual(parts(node), ["head", "rows", "summary"]);
  assert.equal(summaryOf(node).textContent, "1 commit ahead.");
  const [row] = rowsOf(node);
  assert.equal(row.children[0].tag, "span");
  assert.equal(row.children[0].className, "id");
  assert.equal(row.textContent, "0af603bChange settings: risk_threshold Settings");
  assert.ok(buttonOf(node));
  noJargon(node);
});

test("mixed commits: oldest first, and the summary counts the rows", async () => {
  // The status lists them newest first, as git does.
  const node = await panel({ ahead: 3, ahead_issues: [SYNC, ISSUE, SETTINGS] });
  assert.deepEqual(rowsOf(node).map((row) => row.children[0].textContent), ["0af603b", "I-0251", "5c5c5c5"]);
  assert.equal(summaryOf(node).textContent, `${rowsOf(node).length} commits ahead.`);
  assert.match(rowsOf(node)[2].textContent, /Sync$/);
  noJargon(node);
});

const FOUR = [
  { commit: "ddddddd4444", subject: "Four" },
  { commit: "ccccccc3333", subject: "Three" },
  SYNC,
  ISSUE,
];

test("the summary quotes the three panel texts, with no count chip", async () => {
  const at = new Date(Date.now() - 59 * 60 * 1000).toISOString();
  const last_ship = { commit: "0471f0bxxxx", at, issues: ["I-0251"], commits: 4 };
  const ahead = await panel({ ahead: 4, ahead_issues: FOUR, last_ship });
  assert.deepEqual(parts(ahead), ["head", "rows", "summary"]);
  assert.equal(summaryOf(ahead).textContent, "4 commits ahead. Last shipped 59m ago (0471f0b)");
  assert.equal(chipsOf(ahead).length, 0);
  assert.ok(buttonOf(ahead));

  const waiting = await panel({ ahead: 4, ahead_issues: FOUR });
  assert.equal(summaryOf(waiting).textContent, "4 commits ahead.");
  assert.equal(chipsOf(waiting).length, 0);

  const empty = await panel({ last_ship });
  assert.deepEqual(parts(empty), ["head", "summary"]);
  assert.equal(summaryOf(empty).textContent, "Nothing to ship. Your checkout has everything that landed.");
  assert.equal(chipsOf(empty).length, 0);
  assert.equal(buttonOf(empty), null, "hidden when nothing waits and nothing is running");
});

test("empty: the empty line even after a successful ship, with steps on hover", async () => {
  const at = new Date(Date.now() - 59 * 60 * 1000).toISOString();
  const last_ship = { commit: "0471f0bxxxx", at, issues: ["I-0251"], commits: 1 };
  const pull = { at, ok: true, head: "0471f0bxxxx", steps: "restarted the factory" };
  const node = await panel({ pull, last_ship });
  assert.deepEqual(parts(node), ["head", "summary"]);
  assert.equal(summaryOf(node).textContent, "Nothing to ship. Your checkout has everything that landed.");
  assert.equal(summaryOf(node).attrs.title, "restarted the factory", "the flow's own steps on hover");
  assert.equal(buttonOf(node), null);
  noJargon(node);
});

// A stopped or failed ship is an error notice on the Floor; the panel keeps its count.
const errorNotice = () => view.all().find((node) => String(node.className).split(/\s+/).includes("notice-error"));
const noticeText = () => errorNotice()?.textContent.replace(/Dismiss$/, "").replace(/ just now$/, "");

test("a refused ship is an error notice with the fix, and the panel keeps only its count", async () => {
  const pull = { at: new Date().toISOString(), ok: false, refused: true, error: "your checkout has uncommitted changes in 2 files" };
  const last_ship = { commit: "0471f0bxxxx", at: pull.at, issues: ["I-0251"], commits: 1 };
  const node = await panel({ ahead: 1, ahead_issues: [ISSUE], pull, last_ship });
  assert.deepEqual(parts(node), ["head", "rows", "summary"]);
  assert.equal(summaryOf(node).textContent, "1 commit ahead.");
  assert.equal(noticeText(), "Ship stopped: your checkout has uncommitted changes in 2 files. Commit or stash them, then ship again.");
  noJargon(node);
  await panel({ ahead: 4, ahead_issues: FOUR, pull });
  assert.equal(noticeText(), "Ship stopped: your checkout has uncommitted changes in 2 files. Commit or stash them, then ship again.");
  await panel({ ahead: 1, ahead_issues: [ISSUE], pull: { ...pull, error: "your checkout is on 'topic', not 'main'" } });
  assert.equal(noticeText(), "Ship stopped: your checkout is on 'topic', not 'main'. Switch to main, then ship again.");
});

test("a failed ship is an error notice, and the panel keeps only its count", async () => {
  const pull = { at: new Date().toISOString(), ok: false, refused: false, error: "restart: no launcher" };
  const last_ship = { commit: "0471f0bxxxx", at: pull.at, issues: ["I-0251"], commits: 1 };
  const node = await panel({ ahead: 4, ahead_issues: FOUR, pull, last_ship });
  assert.equal(summaryOf(node).textContent, "4 commits ahead.");
  assert.equal(noticeText(), "Ship failed: restart: no launcher.");
  const ok = await panel({ ahead: 4, ahead_issues: FOUR, pull: { ...pull, ok: true } });
  assert.ok(ok);
  assert.equal(errorNotice(), undefined, "no error notice once the ship is fine");
});

test("a ship failure notice can be dismissed, stays gone after a reload, and a different failure shows again", async () => {
  stored.clear();
  const pull = { at: new Date().toISOString(), ok: false, refused: false, error: "the build produced no dist folder" };
  await panel({ ahead: 1, ahead_issues: [ISSUE], pull });
  const button = errorNotice().all().find((node) => node.tag === "button" || node.tagName === "button");
  assert.equal(button?.textContent, "Dismiss");
  button.dispatchEvent({ type: "click" });
  await panel({ ahead: 1, ahead_issues: [ISSUE], pull });
  assert.equal(errorNotice(), undefined, "gone after a poll");
  assert.ok(stored.size, "kept in this browser");
  await panel({ ahead: 1, ahead_issues: [ISSUE], pull: { ...pull, error: "restart: no launcher" } });
  assert.equal(noticeText(), "Ship failed: restart: no launcher.");
});

test("a conflict wait replaces the second sentence on the summary line", async () => {
  const pull = { at: new Date().toISOString(), ok: true, pending: true, waiting: "I-0007", by: "human" };
  const last_ship = { commit: "0471f0bxxxx", at: pull.at, issues: ["I-0251"], commits: 1 };
  const node = await panel({ ahead: 4, ahead_issues: FOUR, pull, last_ship });
  assert.deepEqual(parts(node), ["head", "rows", "summary"]);
  assert.equal(summaryOf(node).textContent, "4 commits ahead. Waiting for I-0007 to resolve the conflict with your main; shipping goes on by itself after it lands.");
  const none = await panel({ ahead: 4, ahead_issues: FOUR, pull });
  assert.equal(summaryOf(none).textContent, "4 commits ahead. Waiting for I-0007 to resolve the conflict with your main; shipping goes on by itself after it lands.");
});

test("running: the button reads Shipping… and stays disabled; the summary is unchanged", async () => {
  const at = new Date(Date.now() - 59 * 60 * 1000).toISOString();
  const last_ship = { commit: "0471f0bxxxx", at, issues: ["I-0251"], commits: 1 };
  const pull = { at: new Date().toISOString(), ok: true, pending: true, by: "human" };
  const node = await panel({ ahead: 4, ahead_issues: FOUR, pull, last_ship });
  assert.deepEqual(parts(node), ["head", "rows", "summary"]);
  assert.equal(summaryOf(node).textContent, "4 commits ahead. Last shipped 59m ago (0471f0b)");
  const button = buttonOf(node);
  assert.equal(button.children[1].textContent, "Shipping…");
  assert.ok("disabled" in button.attrs);

  const cleared = await panel({ pull, last_ship });
  assert.deepEqual(parts(cleared), ["head", "summary"]);
  assert.equal(summaryOf(cleared).textContent, "Nothing to ship. Your checkout has everything that landed.");
  assert.equal(buttonOf(cleared).children[1].textContent, "Shipping…");
  assert.ok("disabled" in buttonOf(cleared).attrs);
});

test("the panel says nothing about the running code or the clone", async () => {
  const code = { running: "3ca1ce3aaaa", workflows: "fb4b194bbbb", behind: [{ sha: "c", subject: "x" }], behind_count: 2, restart: true };
  const node = await panel({ ahead: 1, ahead_issues: [ISSUE] }, { code });
  assert.deepEqual(parts(node), ["head", "rows", "summary"]);
  assert.equal(chipsOf(node).length, 0);
  assert.doesNotMatch(node.textContent, /Factory code|3ca1ce3|older code|still runs|newer|clone|does not run|restart/);
  assert.equal(chipsOf(await panel({}, { code })).length, 0);
});

test("the Ship button is dark, 24px padding and 16px type, and splits the rocket from Ship", async () => {
  const node = await panel({ ahead: 1, ahead_issues: [ISSUE] });
  const button = buttonOf(node);
  // A regular button like Approve, only with a dark fill (owner, 2026-11-26).
  assert.doesNotMatch(button.className, /small/);
  assert.equal(button.children[0].textContent, "🚀");
  assert.equal(button.children[1].textContent, "Ship");
  const css = readFileSync(new URL("../web/styles.css", import.meta.url), "utf8");
  assert.match(css, /button\.btn-ship \{[^}]*--btn-bg: var\(--btn-ship-bg\)/, "Ship keeps its dark fill");
  assert.doesNotMatch(css, /button\.ship-landed \{[^}]*font-size/, "Ship keeps the normal font size");
  assert.match(css, /#ready-to-ship \.head button\.ship-landed \{[^}]*position: absolute/, "the button does not push the heading down");
});

test("no UI string or doc says merge step or Landed work (the changelog keeps its history)", () => {
  const files = (dir, ext) => readdirSync(new URL(dir, import.meta.url), { recursive: true }).filter((name) => name.endsWith(ext) && !name.includes("vendor") && !name.endsWith(".test.mjs")).map((name) => new URL(`${dir}${name}`, import.meta.url));
  for (const file of [...files("../web/", ".js"), ...files("../docs/", ".md"), new URL("../README.md", import.meta.url)]) {
    assert.doesNotMatch(readFileSync(file, "utf8"), /[Mm]erge step|Landed work|Pull into my checkout/, file.pathname);
  }
});
