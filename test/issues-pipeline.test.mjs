// The Issues screen: the shared pipeline chart, the tabs, and the station tab,
// run on a small fake DOM (there is no browser in the test suite).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

class FakeNode {}
class Text extends FakeNode {
  constructor(text) { super(); this.text = text; }
  get textContent() { return this.text; }
}
class Element extends FakeNode {
  constructor(tag) { super(); this.tag = tag; this.children = []; this.attrs = {}; this.className = ""; this.value = ""; }
  get textContent() { return this.children.map((child) => child.textContent).join(""); }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  setAttribute(key, value) { this.attrs[key] = String(value); }
  addEventListener(type, fn) { (this.handlers ??= {})[type] = fn; }
  all(test, out = []) {
    for (const child of this.children) if (child instanceof Element) { if (test(child)) out.push(child); child.all(test, out); }
    return out;
  }
  querySelectorAll() { return []; }
}

const root = new Element("main");
globalThis.Node = FakeNode;
globalThis.window = { scrollY: 0, scrollTo() {} };
globalThis.location = { hash: "" };
globalThis.document = {
  createElement: (tag) => new Element(tag),
  createElementNS: (ns, tag) => new Element(tag),
  createTextNode: (text) => new Text(text),
  getElementById: () => root,
};

const issues = [
  { id: "I-0001", title: "One", state: "needs_info", created_at: "1" },
  { id: "I-0002", title: "Two", state: "building", created_at: "2" },
  { id: "I-0003", title: "Three", state: "done", created_at: "3", updated_at: new Date().toISOString() },
  { id: "I-0004", title: "Four", state: "done", created_at: "4", updated_at: "2020-01-01T00:00:00.000Z" },
  { id: "I-0005", title: "Five", state: "rejected", created_at: "5", updated_at: new Date().toISOString() },
  { id: "I-0006", title: "Six", state: "rejected", created_at: "6", updated_at: "2020-01-01T00:00:00.000Z" },
  { id: "I-0007", title: "Seven", state: "reverted", created_at: "7", updated_at: new Date().toISOString() },
  { id: "I-0008", title: "Eight", state: "split", created_at: "8", updated_at: new Date().toISOString() },
];
const status = { policy: { max_parallel_builds: 2 }, counts: {}, needs_you: [], in_flight: [], paused: false, setup: [], usage: { state: "", probing: false }, budget: { exhausted: false }, clone: {} };
globalThis.fetch = async (path) => {
  const body = path === "/api/status" ? status : { issues };
  return { ok: true, status: 200, text: async () => JSON.stringify(body) };
};

const { ui } = await import("../web/lib/state.js");
const { issuesView } = await import("../web/views/issues.js");
const { issueItem, legendRow, line, positions, priorityField, STATIONS, issuesAt } = await import("../web/views/parts.js");
const { legend, legendShown } = await import("../web/views/chrome.js");
const { STATION_KEYS } = await import("../web/lib/shortcuts.js");

const tabs = () => root.all((node) => node.attrs.role === "tab");
const stations = () => root.all((node) => node.className.split(" ").includes("station"));

test("Needs you is the default filter", () => {
  assert.equal(ui.listFilter, "you");
});

test("the list is headed by the pipeline, then tabs in order", async () => {
  await issuesView("");
  assert.equal(stations().length, 8, "New to Closed");
  assert.deepEqual(stations().map((node) => node.all((child) => child.tag === "b")[0]?.textContent), ["New", "Triage", "Plan", "Build", "Review", "Integrate", "Done", "Closed"]);
  assert.deepEqual(tabs().map((tab) => tab.textContent), ["Needs you 1", "Open 2", "Closed 4", "All 8"]);
  assert.deepEqual(tabs().map((tab) => tab.attrs["aria-selected"]), ["true", "false", "false", "false"]);
});

test("a station route adds one selected tab named like the station", async () => {
  await issuesView("build");
  assert.deepEqual(tabs().map((tab) => tab.textContent), ["Needs you 1", "Open 2", "Closed 4", "All 8", "Build 1"]);
  assert.deepEqual(tabs().map((tab) => tab.attrs["aria-selected"]), ["false", "false", "false", "false", "true"]);
  const active = stations().filter((node) => node.className.includes("active"));
  assert.equal(active.length, 1);
  assert.equal(active[0].attrs.href, "#/issues", "the active station links back");
  assert.equal(active[0].attrs["aria-current"], "true");
});

test("the floor and Issues share the same line", () => {
  const first = line(issues, status.policy);
  const second = line(issues, status.policy, "plan");
  assert.equal(first.children.length, second.children.length);
  assert.equal(first.children[3].attrs.href, "#/issues/build");
});

test("Done and Closed are on the line; their lists count only the last 7 days", async () => {
  const chart = line(issues, status.policy);
  const cell = (key) => chart.children.find((node) => node.className.split(" ").includes(key));
  assert.equal(cell("done").attrs.href, "#/issues/done");
  assert.equal(cell("closed").attrs.href, "#/issues/closed");
  assert.ok(!chart.children.some((node) => node.className.split(" ").includes("ship")));
  const at = (key) => issuesAt(STATIONS.find((station) => station.key === key), issues);
  assert.equal(at("done").length, 1);
  assert.equal(cell("done").all((node) => node.className === "lamp")[0].textContent, "1");
  assert.equal(at("closed").length, 3);
  assert.equal(cell("closed").all((node) => node.className === "lamp")[0].textContent, "3");
  await issuesView("done");
  assert.equal(tabs().at(-1).textContent, "Done 1");
  await issuesView("closed");
  assert.equal(tabs().at(-1).textContent, "Closed 3");
  await issuesView("ship");
  assert.equal(tabs().length, 4, "Ship is not a list; #/ship opens Ready to ship");
});

test("every station with a page has a unique chord letter inside its label", () => {
  const opened = STATIONS.filter((station) => station.href);
  const letters = opened.map((station) => STATION_KEYS[station.key]);
  assert.equal(new Set(letters).size, opened.length);
  for (const station of opened) assert.ok(station.label.toLowerCase().includes(STATION_KEYS[station.key]));
  assert.deepEqual(STATIONS.filter((station) => !station.href).map((station) => station.key), ["new"], "the plus opens a new issue");
  assert.equal(STATION_KEYS.ship, undefined, "Ship has no f-chord");
  assert.equal(STATION_KEYS.done, "d");
  assert.equal(STATION_KEYS.closed, "o");
  assert.deepEqual(opened.map((station) => station.key), ["triage", "plan", "build", "review", "integrate", "done", "closed"]);
});

test("the new-issue plus is white on a dark lamp in both themes", () => {
  const css = readFileSync(new URL("../web/styles.css", import.meta.url), "utf8");
  const add = css.match(/\.station button\.lamp\.add \{[^}]+\}/);
  assert.ok(add, "the add lamp has its own rule");
  assert.match(add[0], /color: var\(--on-fill\);/);
  assert.match(add[0], /background: var\(--uchu-yin-8\);/);
  assert.doesNotMatch(add[0], /var\(--primary-/);
  assert.match(css, /\.line \{[^}]*grid-template-columns: repeat\(8,/);
});

test("the line starts with a plus button that counts nothing, and the page is headed Issues", async () => {
  const first = line(issues, status.policy).children[0];
  const add = first.all((node) => node.tag === "button");
  assert.equal(add.length, 1);
  assert.equal(add[0].textContent, "+");
  assert.equal(add[0].attrs["aria-label"], "New issue");
  assert.equal(first.tag, "div", "not a link to a list");
  assert.equal(first.all((node) => node.tag === "a" || node.className === "lamp").length, 0, "no list and no count");
  assert.ok(!STATIONS.some((station) => station.key === "inbox"));
  await issuesView();
  const titles = root.all((node) => node.tag === "h1");
  assert.equal(titles.length, 0, "a top-level page starts with its content");
});

test("the open form keeps the line on top and has Send, Cancel, then Attach patch", async () => {
  ui.newIssue = true;
  await issuesView();
  const form = root.all((node) => node.tag === "form")[0];
  const buttons = form.all((node) => node.tag === "button").map((node) => node.textContent);
  assert.deepEqual(buttons, ["Send", "Cancel", "Attach patch"]);
  assert.equal(form.all((node) => node.className.split(" ").includes("actions")).length, 1);
  assert.ok(!root.all((node) => node.tag === "button").some((node) => node.textContent === "Close"));
  const order = root.all((node) => node.className === "line" || node.tag === "form").map((node) => node.tag);
  assert.deepEqual(order, ["div", "form"]);
  ui.newIssue = false;
});

test("a delegated row names the child and the child's state", () => {
  const row = issueItem({
    id: "I-0009", title: "Nine", state: "delegated", created_at: "9",
    delegated: { child: "web", issue: "I-0042", state: "building" },
  });
  assert.match(row.textContent, /Delegated to web as I-0042 · Building/);
});

test("a held chain part names its child and why it waits", () => {
  const row = issueItem({
    id: "I-0003", title: "Client", state: "ready", created_at: "3",
    child: "web", parent: "I-0001", after: "I-0002",
    waiting: "waiting for I-0002 (rejected)",
  });
  assert.match(row.textContent, /part of I-0001/);
  assert.match(row.textContent, /for web/);
  assert.match(row.textContent, /waiting for I-0002 \(rejected\)/);
});

test("a reverted issue is listed in Closed, not Done", () => {
  assert.ok(!issuesAt(STATIONS.find((s) => s.key === "done"), issues).some((issue) => issue.state === "reverted"));
  assert.ok(issuesAt(STATIONS.find((s) => s.key === "closed"), issues).some((issue) => issue.state === "reverted"));
});

test("queued, triaging and needs_info are at Triage, after New; queued is an empty circle", async () => {
  const states = ["needs_info", "queued", "triaging"];
  const all = [...issues, ...states.map((state, i) => ({ id: `I-09${i}`, title: state, state, created_at: "9" }))];
  assert.deepEqual(STATIONS.slice(0, 2).map((station) => station.key), ["new", "triage"]);
  const at = (key) => issuesAt(STATIONS.find((s) => s.key === key), all).map((issue) => issue.state);
  for (const state of states) assert.ok(at("triage").includes(state));
  const { positions } = await import("../web/views/parts.js");
  assert.equal(positions(all).get("I-091").tone, "queued");
  assert.equal(positions(all).get("I-090").tone, "yours");
});

test("a row shows a badge for every priority, medium for a missing one", () => {
  const badge = (priority) => issueItem({ id: "I-0010", title: "Ten", state: "queued", created_at: "10", priority })
    .all((node) => node.className.startsWith("chip") && /priority/.test(node.textContent)).map((node) => node.textContent);
  assert.deepEqual(badge("high"), ["High priority"]);
  assert.deepEqual(badge("low"), ["Low priority"]);
  assert.deepEqual(badge("medium"), ["Medium priority"]);
  assert.deepEqual(badge(undefined), ["Medium priority"]);
});

test("places in line follow priority, then age, as the factory takes them", () => {
  const waiting = [
    { id: "I-0011", state: "ready", created_at: "11", priority: "low" },
    { id: "I-0012", state: "ready", created_at: "12" },
    { id: "I-0013", state: "ready", created_at: "13", priority: "high" },
    { id: "I-0014", state: "ready", created_at: "14", priority: "high", after: "I-0011" },
  ];
  const place = positions(waiting);
  assert.deepEqual(waiting.map((issue) => place.get(issue.id).note), ["3rd in line", "2nd in line", "next", "after I-0011"]);
});

test("the line has no text labels and the legend counts each tone, zeros included", () => {
  assert.equal(line(issues, status.policy).all((node) => node.tag === "small").length, 0);
  const mix = [
    { id: "I-1", state: "building", created_at: "1" },
    { id: "I-2", state: "triaging", created_at: "2" },
    { id: "I-3", state: "needs_info", created_at: "3" },
    { id: "I-4", state: "queued", created_at: "4" },
    { id: "I-5", state: "ready", created_at: "5" },
    { id: "I-6", state: "ready", created_at: "6", after: "I-4" },
  ];
  const entries = (list) => legendRow(list).children.map((node) => node.textContent);
  assert.deepEqual(entries(mix), ["agent working (2)", "waiting for you (1)", "waiting for another issue (1)", "waiting for a slot (2)"]);
  assert.deepEqual(entries([]), ["agent working (0)", "waiting for you (0)", "waiting for another issue (0)", "waiting for a slot (0)"]);
});

test("a blocked issue shows waiting for the other id and is not counted as waiting for a slot", () => {
  const mix = [
    { id: "I-0187", state: "building", created_at: "1" },
    { id: "I-1", state: "ready", created_at: "2", after: "I-0187", waiting: "waiting for I-0187 (building)", wait_kind: "blocked" },
    { id: "I-2", state: "queued", created_at: "3", waiting: "waiting for an agent slot: 1 of 1 in use by I-0187", wait_kind: "slot" },
  ];
  assert.match(issueItem(mix[1]).textContent, /waiting for I-0187 \(building\)/);
  assert.equal(positions(mix).get("I-1").tone, "blocked");
  assert.equal(positions(mix).get("I-2").tone, "queued");
  const entries = legendRow(mix).children.map((node) => node.textContent);
  assert.deepEqual(entries, ["agent working (1)", "waiting for you (0)", "waiting for another issue (1)", "waiting for a slot (1)"]);
});

test("approved patches held by a failed sync are not shown as waiting for another issue", () => {
  const waiting = "Merging and landing wait: taking your main failed. Retry the sync, with a note for the agent if it helps.";
  const held = [
    { id: "I-0494", state: "approved", created_at: "1", waiting, wait_kind: "lane" },
    { id: "I-0495", state: "approved", created_at: "2", waiting, wait_kind: "lane" },
  ];
  for (const issue of held) assert.notEqual(positions(held).get(issue.id).tone, "blocked", issue.id);
  const entries = legendRow(held).children.map((node) => node.textContent);
  assert.ok(entries.includes("waiting for another issue (0)"), entries.join(", "));
});

test("agent-run states are blue (running) and human-wait states orange (yours); no purple in the flow widget", () => {
  const tone = (state) => positions([{ id: "I-1", title: state, state, created_at: "1" }]).get("I-1").tone;
  for (const state of ["triaging", "building", "delegated", "merging", "landing"]) assert.equal(tone(state), "running", state);
  for (const state of ["needs_info", "plan_review", "review"]) assert.equal(tone(state), "yours", state);
  const dots = line([{ id: "I-1", title: "p", state: "plan_review", created_at: "1" }], { max_parallel_builds: 1 }, "plan")
    .all((node) => node.tagName === "i" || node.tag === "i").map((node) => node.className);
  assert.ok(dots.every((c) => !c.split(" ").includes("plan")));
  assert.ok(!/\.dots i\.plan/.test(readFileSync(new URL("../web/styles.css", import.meta.url), "utf8")));
});

test("a sync conflict is a tooltip on the Integrate station and a blocked dot on each held patch", () => {
  const text = "Merging and landing wait for I-0297, which resolves a conflict between your main and the factory's commits.";
  const held = (id, state, extra = {}) => ({ id, title: id, state, created_at: id, waiting: text, wait_kind: "blocked", ...extra });
  const list = [
    held("I-1", "approved"),
    held("I-2", "approved"),
    held("I-3", "approved", { rebasing: "run" }),
    { id: "I-4", title: "Build", state: "ready", created_at: "4" },
  ];
  const station = (chart, key) => chart.all((node) => node.className.split(" ").includes("station") && node.className.split(" ").includes(key))[0];
  const dots = (chart, key) => station(chart, key).all((node) => node.tag === "i").map((node) => node.className);
  const chart = line(list, status.policy, "", { text, stations: ["integrate"] });
  assert.equal(station(chart, "integrate").attrs.title, text);
  assert.equal(station(chart, "integrate").textContent.includes("Integrate"), true);
  assert.notEqual(station(chart, "build").attrs.title, text);
  assert.notEqual(station(chart, "review").attrs.title, text);
  assert.deepEqual(dots(chart, "integrate"), ["blocked", "blocked", "blocked"]);
  const plain = line(list.map(({ waiting, wait_kind, ...issue }) => issue), status.policy);
  assert.equal(plain.all((node) => node.attrs.title === text).length, 0);
  assert.deepEqual(dots(plain, "integrate"), ["queued", "queued", "queued"]);
});

test("a station's circles run full, then dotted, then the rest", () => {
  const mixed = [
    { id: "I-0010", title: "Queued", state: "ready", created_at: "1" },
    { id: "I-0011", title: "Blocked", state: "ready", after: "I-0099", created_at: "2" },
    { id: "I-0012", title: "Building", state: "building", created_at: "3" },
    { id: "I-0013", title: "Queued too", state: "ready", created_at: "4" },
    { id: "I-0099", title: "Dependency", state: "building", created_at: "5" },
  ];
  const build = line(mixed, status.policy).all((node) => node.className.split(" ").includes("build"))[0];
  const circles = build.all((node) => node.tag === "i").map((node) => node.className);
  assert.deepEqual(circles, ["running", "running", "blocked", "queued", "queued"]);
});

test("Done and Closed show no circles or +N count; other stations still do", () => {
  const now = new Date().toISOString();
  const many = (state, n) => Array.from({ length: n }, (_, i) => ({ id: `I-${state}${i}`, title: "x", state, created_at: "1", updated_at: now }));
  const chart = line([...many("done", 12), ...many("closed", 12), ...many("building", 12)], status.policy);
  const at = (key) => chart.all((node) => node.className.split(" ").includes("station") && node.className.split(" ").includes(key))[0];
  for (const key of ["done", "closed"]) {
    assert.equal(at(key).all((node) => node.tag === "i").length, 0);
    assert.ok(!/\+\d/.test(at(key).textContent));
    assert.equal(at(key).all((node) => node.className === "dots").length, 1);
  }
  assert.ok(at("build").all((node) => node.tag === "i").length > 0);
  assert.match(readFileSync(new URL("../web/styles.css", import.meta.url), "utf8"), /\.station\.done \{ --hue: var\(--phase-done\); \}/);
});

test("the line draws one dot per issue, classed by what the issue waits for", () => {
  const list = [
    { id: "I-1", title: "a", state: "building", created_at: "1" },
    { id: "I-2", title: "b", state: "plan_review", created_at: "2" },
  ];
  const classes = (chart) => chart.all((node) => node.tag === "i").map((node) => node.className);
  assert.ok(classes(line(list, status.policy)).includes("running"));
  assert.ok(classes(line(list, status.policy)).includes("yours"));
  assert.deepEqual(legendRow(list).all((node) => node.tag === "i").map((node) => node.className), ["running", "yours", "blocked", "queued"]);
});

test("the indicators are grey: a pulsing dot, a ringed ?, a dotted ring", () => {
  const css = readFileSync(new URL("../web/styles.css", import.meta.url), "utf8");
  const rule = (selector) => css.match(new RegExp(`${selector.replace(/[.\\]/g, "\\$&")}[^{]*\\{([^}]*)\\}`))?.[1] ?? "";
  assert.match(rule(".dots i.running"), /background: color-mix\(in oklab, var\(--muted\) 70%, transparent\)[\s\S]*animation: pulse-fill/);
  assert.match(css, /prefers-reduced-motion: reduce\) \{\s*\.dots i\.running,\s*\.line-legend i\.running \{ animation: none; \}/);
  assert.match(rule(".dots i.yours::before"), /content: "\?"/);
  assert.doesNotMatch(rule(".dots i.yours"), /animation/);
  assert.match(rule(".dots i.blocked"), /dotted/);
  assert.doesNotMatch(css, /\.(dots|line-legend) i\.(running|yours)[^{]*\{[^}]*var\(--(blue|amber)\)/);
});

test("the legend is shown by default, toggles at once and survives blocked storage", () => {
  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  globalThis.localStorage = storage;
  try {
    assert.equal(legendShown(storage), true);
    let drawn = 0;
    const button = (nodes) => nodes.find((n) => n?.className === "legend-toggle").children[0];
    let nodes = legend(issues, () => drawn++);
    assert.ok(nodes[0].className.includes("line-legend"));
    assert.equal(button(nodes).attrs["aria-label"], "Hide legend");
    button(nodes).handlers.click();
    assert.equal(drawn, 1);
    nodes = legend(issues, () => drawn++);
    assert.equal(nodes[0], null);
    assert.equal(button(nodes).attrs["aria-label"], "Show legend");
    assert.equal(legendShown(storage), false);
    button(nodes).handlers.click();
    assert.equal(legendShown(storage), true);
    const blocked = { getItem() { throw new Error("blocked"); }, setItem() { throw new Error("blocked"); } };
    assert.equal(legendShown(blocked), true);
    globalThis.localStorage = blocked;
    nodes = legend(issues, () => drawn++);
    button(nodes).handlers.click();
    assert.equal(legendShown(blocked), false);
    nodes = legend(issues, () => drawn++);
    assert.equal(nodes[0], null);
    assert.equal(button(nodes).attrs["aria-label"], "Show legend");
    button(nodes).handlers.click();
    assert.equal(legendShown(blocked), true);
  } finally {
    delete globalThis.localStorage;
  }
});
