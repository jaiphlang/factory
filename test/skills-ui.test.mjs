// The Skills page's buttons while the factory is busy, and a save that never
// finishes: the buttons are off only while a save would be refused, the page
// says why, and a failed or lost save always gives them back.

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
  append(...nodes) { for (const node of nodes) { node.parent = this; this.children.push(node); } }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  setAttribute(key, value) { this.attrs[key] = String(value); }
  getAttribute(key) { return this.attrs[key] ?? null; }
  removeAttribute(key) { delete this.attrs[key]; }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this); this.parent = null; }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  all() { return this.children.flatMap((child) => (child instanceof Element ? [child, ...child.all()] : [])); }
  matches(selector) {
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
globalThis.location = { hash: "#/skills" };
globalThis.localStorage = { getItem: () => null, setItem() {} };

const status = {
  counts: {}, needs_you: [], in_flight: [], policy: {}, budget: { used: 0, limit: 10, exhausted: false },
  usage: { enabled: false }, clone: { workspace: "/repo", path: "/clone", ahead: 0, busy: false, writing: false },
  base_branch: "main", paused: false, setup: [], last_error: null, isolation: "docker", project: "demo",
};
const skills = {
  steps: [{ id: "build", label: "Build", detail: "" }],
  skills: [{ name: "release-notes", path: ".jaiph/factory/skills/release-notes/SKILL.md", files: 1, description: "Notes", stages: ["build"] }],
};

// Each test sets how the server answers; `null` never answers.
let answer = () => ({});
globalThis.fetch = async (url, options = {}) => {
  if (url === "/api/status") return reply(status);
  if (url === "/api/skills" && !options.body) return reply(skills);
  const body = answer(url, options);
  if (body === null) {
    return new Promise((resolve, reject) => {
      options.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    });
  }
  return body instanceof Error ? { ok: false, status: 500, text: async () => JSON.stringify({ error: body.message }) } : reply(body);
};
function reply(body) {
  return { ok: true, status: 200, text: async () => JSON.stringify(body) };
}

const { skillsView } = await import("../web/views/skills.js");
const { commitChange, timing } = await import("../web/lib/api.js");
const { pageErrorNotice, clearPageError } = await import("../web/lib/dom.js");
const { forgetSignature, hooks, ui, view } = await import("../web/lib/state.js");
const { Factory } = await import("../server/factory/index.mjs");

ui.skills ??= {};
hooks.refresh = async () => { forgetSignature(); await skillsView(); };

async function draw(clone) {
  Object.assign(status.clone, clone);
  ui.skills.form = "new";
  ui.skills.saving = false;
  forgetSignature();
  await skillsView();
}
const button = (label) => view.querySelectorAll("button").find((node) => node.textContent === label);
const off = (label) => "disabled" in button(label).attrs;
const WRITING = /The factory is saving another change/;
// commitChange redraws without waiting, as the app does: let that redraw run.
const settled = () => new Promise((resolve) => setTimeout(resolve, 5));

test("while the factory lands a change, Add skill and Remove stay on", async () => {
  await draw({ busy: true, writing: false });
  assert.equal(off("Add skill"), false);
  assert.equal(off("Remove"), false);
  assert.doesNotMatch(view.textContent, WRITING);
});

test("while the factory writes, the buttons are off, the page says why, and they come back on their own", async () => {
  await draw({ busy: true, writing: true });
  assert.equal(off("Add skill"), true);
  assert.equal(off("Remove"), true);
  assert.match(view.textContent, WRITING);
  assert.doesNotMatch(view.textContent, /clone|lane/);
  // The next poll after the write ends draws the page again.
  status.clone.writing = false;
  await skillsView();
  assert.equal(off("Add skill"), false);
  assert.doesNotMatch(view.textContent, WRITING);
});

test("a save whose status check fails clears saving and says so", async () => {
  await draw({ busy: false, writing: false });
  timing.savePollMs = 1;
  answer = (url) => (url === "/api/skills" ? { run_id: "r1" } : new Error("internal error"));
  const seen = [];
  const ok = await commitChange("/skills", { name: "x" }, "Skill added", (value) => { seen.push(value); ui.skills.saving = value; });
  assert.equal(ok, false);
  assert.deepEqual(seen, [true, false]);
  await settled();
  assert.match(pageErrorNotice().textContent, /stopped answering while saving/);
  assert.equal(off("Add skill"), false);
  assert.doesNotMatch(view.textContent, /Validating and committing/);
  clearPageError();
});

test("a save whose status check never answers still clears saving", async () => {
  await draw({ busy: false, writing: false });
  timing.savePollMs = 1;
  timing.answerMs = 20;
  answer = (url) => (url === "/api/skills" ? { run_id: "r2" } : null);
  const seen = [];
  const ok = await commitChange("/skills", { name: "x" }, "Skill added", (value) => { seen.push(value); ui.skills.saving = value; });
  assert.equal(ok, false);
  assert.deepEqual(seen, [true, false]);
  await settled();
  assert.match(pageErrorNotice().textContent, /stopped answering while saving/);
  assert.equal(off("Add skill"), false);
  clearPageError();
  timing.answerMs = 20000;
});

test("a save still running after the last check says so and clears saving", async () => {
  await draw({ busy: false, writing: false });
  timing.savePollMs = 1;
  timing.saveTries = 2;
  answer = (url) => (url === "/api/skills" ? { run_id: "r3" } : { status: "running" });
  const seen = [];
  assert.equal(await commitChange("/skills", { name: "x" }, "Skill added", (value) => { seen.push(value); }), false);
  assert.deepEqual(seen, [true, false]);
  assert.match(pageErrorNotice().textContent, /Still saving after a minute/);
  clearPageError();
  timing.saveTries = 120;
});

test("cloneWriting is true only for runs that write, not for Integrate", () => {
  const writing = (active) => Factory.prototype.cloneWriting.call({ store: { state: { active } } });
  assert.equal(writing([{ def: "integrate", lane: true }]), false);
  assert.equal(writing([{ def: "review" }]), false);
  for (const def of ["save_files", "sync", "undo", "validate_landed", "ship"]) assert.equal(writing([{ def, lane: true }]), true, def);
});
