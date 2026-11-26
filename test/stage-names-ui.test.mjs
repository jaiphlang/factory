// The stage line New to Ship and the Ready to ship panel: one name per
// stored state, the eight stations in order, the Ship count, the shipped
// mark, run tags, and the panel's parts in order for each case.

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

const status = {
  counts: {},
  needs_you: [],
  in_flight: [],
  policy: { max_parallel_builds: 1, risk_threshold: 5, auto_merge: "low", auto_merge_max_lines: 200, usage_gate: true, max_review_fixes: 2, max_runs_per_day: 50 },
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
const { line, issueItem, STATIONS } = await import("../web/views/parts.js");
const { RUN_LABELS, STATE, phaseOf, runTag, statesAt } = await import("../web/lib/format.js");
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
  assert.equal(STATE.merging[0], "Checking");
  assert.equal(STATE.reviewed[0], "Waiting for the check");
  for (const station of ["new", "ship"]) assert.deepEqual(statesAt(station), [], `${station} holds no issue`);
});

test("the Floor shows the eight stations in order, New to Ship, with no Done or Closed", async () => {
  await panel();
  const stations = view.all().filter((node) => node.className.split(" ").includes("station"));
  assert.deepEqual(stations.map((node) => node.all().find((child) => child.tag === "b").textContent), ["New", "Triage", "Plan", "Build", "Check", "Review", "Land", "Ship"]);
});

test("the Ship station counts the landed issues waiting and opens Ready to ship", () => {
  const ship = (count) => line([], status.policy, "", count).children.at(-1);
  assert.equal(ship(3).all().find((node) => node.className === "lamp").textContent, "3");
  assert.equal(ship(3).attrs.title, "3 landed waiting");
  assert.equal(ship(3).attrs.href, "#/ship");
  assert.equal(ship(0).all().find((node) => node.className === "lamp").textContent, "0");
  ui.status = { clone: { landed_waiting: 2 } };
  assert.equal(line([], status.policy).children.at(-1).attrs.title, "2 landed waiting", "from the status by default");
  delete ui.status;
});

test("a shipped issue shows its mark in a list row; an unshipped landed one does not", () => {
  const done = { id: "I-0001", title: "One", state: "done", created_at: "1" };
  const marks = (row) => row.all().filter((node) => node.textContent === "Shipped" && node.className.startsWith("chip"));
  const shipped = marks(issueItem({ ...done, shipped: { commit: "abc1234def", at: "2026-11-26T11:42:00Z" } }));
  assert.equal(shipped.length, 1);
  assert.match(shipped[0].attrs.title, /abc1234/);
  assert.equal(marks(issueItem(done)).length, 0);
});

test("run tags are one lowercase stage word with no parentheses, for the keys and the old stored words", () => {
  const stages = new Set(["rebase", "new", "triage", "plan", "build", "check", "review", "land", "ship"]);
  const defs = ["triage", "build", "review_patch", "review_merge", "land_merge"];
  const tags = [...Object.keys(RUN_LABELS).map((label) => runTag(label)), ...["merge", undefined].flatMap((label) => defs.map((def) => runTag(label, def) ?? { text: phaseOf(def), title: "" }))];
  for (const tag of tags) {
    assert.match(tag.text, /^[a-z]+$/, tag.text);
    assert.ok(stages.has(tag.text), tag.text);
  }
  for (const label of Object.keys(RUN_LABELS)) assert.ok(runTag(label).title.length > 20 && runTag(label).title.length <= 150, label);
  for (const label of ["rebase", "rebase (off the lane)", "Rebasing"]) assert.equal(runTag(label).text, "rebase");
  for (const label of ["check-only", "merge (check only)", "Checking"]) assert.equal(runTag(label).text, "check");
  assert.match(runTag("rebase").title, /no longer applies/);
  assert.match(runTag("check-only").title, /Replaying the patch/);
  assert.equal(runTag("merge", "review_merge").text, "check");
  assert.equal(runTag("merge", "land_merge").text, "land");
  assert.equal(runTag(undefined), null);
});

test("an issue commit: heading, summary, the row, with Ship in the header", async () => {
  const node = await panel({ ahead: 1, ahead_issues: [ISSUE] });
  assert.deepEqual(parts(node), ["head", "summary", "rows"]);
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
  assert.equal(node.querySelector("ul").nextElementSibling, null, "no Ship row under the list");
  assert.ok(!node.textContent.includes("Fast-forwards"));
  noJargon(node);
});

test("a settings commit: its short hash and subject, labelled Settings, and the button in the header", async () => {
  const node = await panel({ ahead: 1, ahead_issues: [SETTINGS] });
  assert.deepEqual(parts(node), ["head", "summary", "rows"]);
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
  assert.deepEqual(parts(ahead), ["head", "summary", "rows"]);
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

test("a refused ship replaces the second sentence, including when nothing has shipped yet", async () => {
  const pull = { at: new Date().toISOString(), ok: false, refused: true, error: "your checkout has uncommitted changes in 2 files" };
  const last_ship = { commit: "0471f0bxxxx", at: pull.at, issues: ["I-0251"], commits: 1 };
  const node = await panel({ ahead: 1, ahead_issues: [ISSUE], pull, last_ship });
  assert.deepEqual(parts(node), ["head", "summary", "rows"]);
  assert.equal(summaryOf(node).textContent, "1 commit ahead. Ship stopped: your checkout has uncommitted changes in 2 files. Commit or stash them, then ship again.");
  noJargon(node);
  const none = await panel({ ahead: 4, ahead_issues: FOUR, pull });
  assert.equal(summaryOf(none).textContent, "4 commits ahead. Ship stopped: your checkout has uncommitted changes in 2 files. Commit or stash them, then ship again.");
  const other = await panel({ ahead: 1, ahead_issues: [ISSUE], pull: { ...pull, error: "your checkout is on 'topic', not 'main'" } });
  assert.equal(summaryOf(other).textContent, "1 commit ahead. Ship stopped: your checkout is on 'topic', not 'main'. Switch to main, then ship again.");
});

test("a failed ship replaces the second sentence", async () => {
  const pull = { at: new Date().toISOString(), ok: false, refused: false, error: "restart: no launcher" };
  const last_ship = { commit: "0471f0bxxxx", at: pull.at, issues: ["I-0251"], commits: 1 };
  const node = await panel({ ahead: 4, ahead_issues: FOUR, pull, last_ship });
  assert.equal(summaryOf(node).textContent, "4 commits ahead. Ship failed: restart: no launcher.");
  const none = await panel({ ahead: 4, ahead_issues: FOUR, pull });
  assert.equal(summaryOf(none).textContent, "4 commits ahead. Ship failed: restart: no launcher.");
});

test("a conflict wait replaces the second sentence on the summary line", async () => {
  const pull = { at: new Date().toISOString(), ok: true, pending: true, waiting: "I-0007", by: "human" };
  const last_ship = { commit: "0471f0bxxxx", at: pull.at, issues: ["I-0251"], commits: 1 };
  const node = await panel({ ahead: 4, ahead_issues: FOUR, pull, last_ship });
  assert.deepEqual(parts(node), ["head", "summary", "rows"]);
  assert.equal(summaryOf(node).textContent, "4 commits ahead. Waiting for I-0007 to resolve the conflict with your main; shipping goes on by itself after it lands.");
  const none = await panel({ ahead: 4, ahead_issues: FOUR, pull });
  assert.equal(summaryOf(none).textContent, "4 commits ahead. Waiting for I-0007 to resolve the conflict with your main; shipping goes on by itself after it lands.");
});

test("running: the button reads Shipping… and stays disabled; the summary is unchanged", async () => {
  const at = new Date(Date.now() - 59 * 60 * 1000).toISOString();
  const last_ship = { commit: "0471f0bxxxx", at, issues: ["I-0251"], commits: 1 };
  const pull = { at: new Date().toISOString(), ok: true, pending: true, by: "human" };
  const node = await panel({ ahead: 4, ahead_issues: FOUR, pull, last_ship });
  assert.deepEqual(parts(node), ["head", "summary", "rows"]);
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
  assert.deepEqual(parts(node), ["head", "summary", "rows"]);
  assert.equal(chipsOf(node).length, 0);
  assert.doesNotMatch(node.textContent, /Factory code|3ca1ce3|older code|still runs|newer|clone|does not run|restart/);
  assert.equal(chipsOf(await panel({}, { code })).length, 0);
});

test("the Ship button is dark, 24px padding and 16px type, and splits the rocket from Ship", async () => {
  const node = await panel({ ahead: 1, ahead_issues: [ISSUE] });
  const button = buttonOf(node);
  assert.doesNotMatch(button.className, /small/);
  assert.equal(button.children[0].textContent, "🚀");
  assert.equal(button.children[1].textContent, "Ship");
  const css = readFileSync(new URL("../web/styles.css", import.meta.url), "utf8");
  assert.doesNotMatch(css, /\.landed-issues \+ \.row button\.ship-landed \{\s*margin-left/);
  assert.doesNotMatch(css, /button\.ship-landed \{[^}]*background: var\(--surface\)/);
  assert.match(css, /button\.ship-landed \{[^}]*background: #3a4655/);
  assert.match(css, /button\.ship-landed \{[^}]*color: #fff/);
  assert.match(css, /button\.ship-landed \{[^}]*padding: var\(--space-8\) var\(--space-24\)/);
  assert.match(css, /button\.ship-landed \{[^}]*font-size: 16px/);
  assert.match(css, /button\.ship-landed \.ship-rocket \{[^}]*font-size: 16px/);
});

test("no UI string or doc says merge step or Landed work (the changelog keeps its history)", () => {
  const files = (dir, ext) => readdirSync(new URL(dir, import.meta.url), { recursive: true }).filter((name) => name.endsWith(ext) && !name.includes("vendor") && !name.endsWith(".test.mjs")).map((name) => new URL(`${dir}${name}`, import.meta.url));
  for (const file of [...files("../web/", ".js"), ...files("../docs/", ".md"), new URL("../README.md", import.meta.url)]) {
    assert.doesNotMatch(readFileSync(file, "utf8"), /[Mm]erge step|Landed work|Pull into my checkout/, file.pathname);
  }
});
