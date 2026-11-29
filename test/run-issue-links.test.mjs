// Running now: the row opens the issue, the def name opens the run.
// Runs list and the run page link to the issue when the run belongs to one.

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
    event.stopPropagation ??= function () { this._stopped = true; };
    for (const fn of this.listeners[event.type] ?? []) fn(event);
    if (!event._stopped) this.parent?.dispatchEvent?.(event);
  }
  click() {
    this.dispatchEvent({ type: "click", target: this, currentTarget: this, _stopped: false, stopPropagation() { this._stopped = true; }, preventDefault() {} });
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
globalThis.localStorage = { getItem: () => null, setItem() {} };

const started = "2026-11-25T10:00:00.000Z";
const issueKey = "2026-11-25~10-00-00-factory.jh";
const schedKey = "2026-11-25~11-00-00-factory.jh";
const issueRunHref = `#/run/${encodeURIComponent(issueKey)}`;
const schedRunHref = `#/run/${encodeURIComponent(schedKey)}`;

const status = {
  counts: {},
  needs_you: [],
  in_flight: [
    { def: "build", issue: "I-0001", title: "Add a banner", key: issueKey, run_id: "r-issue", started_at: started },
    { def: "import_github_issues", schedule: "github", key: schedKey, run_id: "r-sched", started_at: started },
  ],
  policy: { max_parallel_builds: 1, risk_threshold: 5, auto_land: "low", auto_land_max_lines: 200, usage_gate: true, max_review_fixes: 2, max_runs_per_day: 80 },
  budget: { used: 0, limit: 80, exhausted: false },
  usage: { enabled: false },
  clone: { workspace: "/repo", path: "/clone", ahead: 0 },
  base_branch: "main",
  paused: false,
  setup: [],
  last_error: null,
};

const issueRun = {
  key: issueKey, run_id: "r-issue", def: "build", source: "factory.jh", started_at: started, ended_at: started,
  status: "succeeded", steps: 2, failed_steps: 0, prompts: 1, issue: "I-0001",
};
const schedRun = {
  key: schedKey, run_id: "r-sched", def: "import_github_issues", source: "factory.jh", started_at: started, ended_at: started,
  status: "succeeded", steps: 1, failed_steps: 0, prompts: 0,
};
const issueDetail = {
  ...issueRun, steps: [], artifacts: [], timeline: [], cancellable: false, graphable: false,
};
const schedDetail = {
  ...schedRun, steps: [], artifacts: [], timeline: [], cancellable: false, graphable: false,
};

globalThis.fetch = async (url) => {
  const body = url === "/api/issues" ? { issues: [] }
    : url === "/api/activity" ? { events: [] }
    : url === "/api/status" ? status
    : url === "/api/runs?limit=100" ? { runs: [issueRun, schedRun], total: 2 }
    : url === `/api/runs/${encodeURIComponent(issueKey)}` ? issueDetail
    : url === `/api/runs/${encodeURIComponent(schedKey)}` ? schedDetail
    : {};
  return { ok: true, status: 200, text: async () => JSON.stringify(body) };
};

const { floorView } = await import("../web/views/floor.js");
const { runView, runsView } = await import("../web/views/runs.js");
const { forgetSignature, view } = await import("../web/lib/state.js");

function runningItems() {
  const heading = view.querySelectorAll("h2").find((node) => node.textContent.startsWith("Running now"));
  return heading.parent.children.find((node) => node.className === "list").children.filter((node) => node instanceof Element);
}

function defLink(row) {
  return row.querySelectorAll("a").find((node) => (node.attrs.href ?? "").startsWith("#/run/")) ?? null;
}

function issueLinks() {
  return view.querySelectorAll("a").filter((node) => (node.attrs.href ?? "").startsWith("#/issue/"));
}

test("clicking a Running now row goes to the issue; the tag goes to the run", async () => {
  forgetSignature();
  location.hash = "#/";
  await floorView();
  const [issueRow, schedRow] = runningItems();
  assert.equal(issueRow.tag, "div");
  assert.equal(issueRow.className, "item");
  assert.equal(issueRow.attrs.tabindex, "0");
  issueRow.click();
  assert.equal(location.hash, "#/issue/I-0001");

  location.hash = "#/";
  const def = defLink(issueRow);
  assert.equal(def.attrs.href, issueRunHref);
  assert.equal(def.textContent, "Build");
  // The stage word appears once: as the run tag, not again in the row.
  assert.doesNotMatch(issueRow.textContent, /Build[\s\S]*Build/);
  def.click();
  assert.equal(location.hash, issueRunHref);
  assert.notEqual(location.hash, "#/issue/I-0001");

  location.hash = "#/";
  assert.equal(schedRow.tag, "a");
  assert.equal(schedRow.attrs.href, schedRunHref);
  assert.equal(defLink(schedRow), null);
  schedRow.click();
  assert.equal(location.hash, schedRunHref);
});

test("the Runs list and run page link to the issue for an issue run, and not for a schedule run", async () => {
  forgetSignature();
  location.hash = "#/";
  await runsView();
  const headers = view.querySelector("thead").all().filter((node) => node.tag === "th").map((node) => node.textContent);
  assert.deepEqual(headers, ["Started", "Issue", "Flow", "Source", "Status", "Steps", "Took"]);
  const rows = view.querySelector("tbody").children.filter((node) => node.tag === "tr");
  assert.equal(rows[0].children[1].textContent, "I-0001");
  assert.equal(rows[1].children[1].textContent, "—");
  const listLinks = issueLinks();
  assert.equal(listLinks.length, 1);
  assert.equal(listLinks[0].attrs.href, "#/issue/I-0001");
  assert.equal(listLinks[0].textContent, "I-0001");
  listLinks[0].click();
  assert.equal(location.hash, "#/issue/I-0001");

  forgetSignature();
  location.hash = "#/";
  await runView(issueKey);
  const pageLinks = issueLinks();
  assert.equal(pageLinks.length, 1);
  assert.equal(pageLinks[0].attrs.href, "#/issue/I-0001");

  forgetSignature();
  await runView(schedKey);
  assert.equal(issueLinks().length, 0);
});
