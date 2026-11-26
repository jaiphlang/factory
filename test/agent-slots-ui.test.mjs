// Settings shows the agent slots as the server computes them: the split,
// why the number in effect differs from the saved one, and a warning when
// builds are allowed more than the slots. The Floor names a check that
// needs no agent.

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

const agents = { max: 2, saved: 4, text: "2 agents, shared by priority, then stage in turn, then age", note: "Set by FACTORY_MAX_CONCURRENT=2; the saved 4 is not used", builds_warning: "Above the 2 agents: at most 2 build at once" };
const status = {
  counts: {}, needs_you: [], paused: false, setup: [], last_error: null, demo: true, check: "npm test", context: [], project: "demo",
  in_flight: [{ def: "review_merge", issue: "I-0007", title: "Fix the footer", label: "check-only", started_at: new Date().toISOString(), key: "k1" }],
  policy: { max_parallel_builds: 3, max_agents: 4, risk_threshold: 5, auto_merge: "low", auto_merge_max_lines: 200, usage_gate: true, max_review_fixes: 2, max_runs_per_day: 80 },
  agents,
  budget: { used: 1, limit: 80, exhausted: false },
  usage: { enabled: false },
  clone: { workspace: "/repo", path: "/clone", ahead: 0 },
  base_branch: "main", isolation: "host", worker_image: "", worker_image_saved: "", worker_image_next: "", restartable: true,
  agent: { ok: true, at: new Date().toISOString() }, ledger: "/ledger", drop_folder: "/drop", config_file: "/config",
};

globalThis.fetch = async (url) => {
  const body = url === "/api/issues" ? { issues: [] } : url === "/api/activity" ? { events: [] } : url === "/api/status" ? status : {};
  return { ok: true, status: 200, text: async () => JSON.stringify(body) };
};

const { floorView } = await import("../web/views/floor.js");
const { settingsView } = await import("../web/views/settings.js");
const { forgetSignature, view } = await import("../web/lib/state.js");

test("Settings shows the split, the FACTORY_MAX_CONCURRENT override and the builds warning, with no banner", async () => {
  forgetSignature();
  await settingsView();
  const input = view.querySelector('[aria-label="Agents at the same time"]');
  assert.equal(input.value, 4, "the field edits the saved max_agents");
  const field = input.parent;
  assert.match(field.textContent, /2 agents, shared by priority, then stage in turn, then age/);
  assert.match(field.textContent, /Set by FACTORY_MAX_CONCURRENT=2; the saved 4 is not used/);
  const warning = view.all().find((node) => node.className === "field-warn");
  assert.equal(warning.textContent, "Above the 2 agents: at most 2 build at once");
  assert.equal(warning.attrs.role, "status");
  assert.doesNotMatch(view.textContent, /kept for builds|build_floor/);
  assert.equal(view.all().filter((node) => node.className.split(" ").includes("banner")).length, 0, "the warnings are inline, not banners");

  agents.note = "";
  agents.builds_warning = "";
  forgetSignature();
  await settingsView();
  assert.equal(view.all().find((node) => node.className === "field-warn"), undefined);
  assert.match(view.textContent, /Checks stay one at a time/);
  assert.doesNotMatch(view.textContent, /FACTORY_MAX_CONCURRENT/);
});

// The Running now row holding the link to the run k1, and its tag (the live chip).
function runningRow() {
  const row = view.all().find((node) => node.className === "item" && node.all().some((child) => child.tag === "a" && child.attrs.href === "#/run/k1"));
  assert.ok(row, "a Running now row links to #/run/k1");
  return { row, tag: row.all().find((node) => node.className.startsWith("chip")) };
}

test("the Floor tags a check that needs no agent on its Running now row, from the key or the old stored words", async () => {
  for (const label of ["check-only", "merge (check only)", "Checking"]) {
    status.in_flight = [{ ...status.in_flight[0], label }];
    forgetSignature();
    await floorView();
    const { tag } = runningRow();
    assert.equal(tag.textContent, "check");
    assert.equal(tag.attrs.title, "Replaying the patch on the newest code and running the check.");
  }
  for (const label of ["rebase", "rebase (off the lane)", "Rebasing"]) {
    status.in_flight = [{ ...status.in_flight[0], label }];
    forgetSignature();
    await floorView();
    const { tag } = runningRow();
    assert.equal(tag.textContent, "rebase");
    assert.equal(tag.attrs.title, "The patch no longer applies to the newest code; an agent is updating it.");
  }
  status.in_flight = [{ ...status.in_flight[0], label: undefined }];
  forgetSignature();
  await floorView();
  const { row, tag } = runningRow();
  assert.equal(tag.textContent, "check", "without a label, the stage its def belongs to");
  assert.doesNotMatch(row.textContent, /check only|\(/);
});

test("the issue's history tags the run of a check that needs no agent", async () => {
  const { timeline } = await import("../web/views/timeline.js");
  const run = { run_id: "r1", def: "review_merge", status: "running", started_at: new Date().toISOString(), label: "merge (check only)" };
  const tagOf = (entry) => timeline({ history: [], thread: [], runs: [entry] }).all().find((node) => node.tag === "summary").children[1];
  for (const label of ["check-only", "merge (check only)", "Checking"]) {
    const tag = tagOf({ ...run, label });
    assert.equal(tag.textContent, "check");
    assert.match(tag.attrs.title, /Replaying the patch/);
  }
  assert.equal(tagOf({ ...run, label: "rebase (off the lane)" }).textContent, "rebase");
  assert.equal(tagOf({ ...run, label: "merge" }).textContent, "check", "the old merge label follows the def");
  assert.equal(tagOf({ ...run, def: "land_merge", label: "merge" }).textContent, "land");
  assert.doesNotMatch(timeline({ history: [], thread: [], runs: [{ ...run, label: undefined }] }).textContent, /check only|\(/);
});
