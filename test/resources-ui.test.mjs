// The Resources tab: related repositories added, edited and removed through
// the settings path, the notes about credentials and read-only mounts, and
// the skills listed read-only. Drawn on a small fake DOM (there is no
// browser in the test suite).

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
    this.tag = tag; this.children = []; this.attrs = {}; this.listeners = {}; this.parent = null; this.value = ""; this.className = "";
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
  removeAttribute(key) { delete this.attrs[key]; }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  dispatchEvent(event) { for (const fn of this.listeners[event.type] ?? []) fn(event); }
  click() { this.dispatchEvent({ type: "click", target: this }); }
  all() { return this.children.flatMap((child) => (child instanceof Element ? [child, ...child.all()] : [])); }
  querySelectorAll() { return []; }
}

const slots = { view: new Element("main"), toast: new Element("div"), "page-error": new Element("div") };
globalThis.Node = FakeNode;
globalThis.document = {
  createElement: (tag) => new Element(tag),
  createTextNode: (text) => new Text(text),
  getElementById: (id) => slots[id] ?? null,
};
globalThis.window = { scrollY: 0, scrollTo() {} };
let confirmed = true;
globalThis.confirm = () => confirmed;

const status = {
  paused: false, setup: [], usage: { state: "ok", last: {} }, budget: { exhausted: false }, clone: {}, last_error: null,
  isolation: "docker",
  context: [{ name: "lib", source: "/home/me/lib", path: "~/lib", branch_saved: "main", seen_at: "/context/lib", commit: "0123456789abcdef", branch: "main", synced_at: null, error: "", syncing: false }],
};
const skills = {
  steps: [{ id: "triage", label: "Triage" }, { id: "build", label: "Build" }],
  skills: [{ name: "release-notes", path: ".jaiph/factory/skills/release-notes", description: "Use for user-visible changes.", stages: ["build"], files: 1 }],
};

// Every POST to /api/settings; `refuse` answers the next one with an error.
const writes = [];
let refuse = null;
globalThis.fetch = async (url, opts = {}) => {
  if (url === "/api/settings") {
    const body = JSON.parse(opts.body);
    writes.push(body);
    if (refuse) {
      const error = refuse;
      refuse = null;
      return { ok: false, status: 409, text: async () => JSON.stringify({ error }) };
    }
    if (body.add_context) status.context = [...status.context, { ...body.add_context, source: body.add_context.path ?? body.add_context.url, seen_at: `/context/${body.add_context.name}` }];
    if (body.remove_context) status.context = status.context.filter((entry) => entry.name !== body.remove_context);
    return { ok: true, status: 200, text: async () => "{}" };
  }
  const body = url === "/api/skills" ? skills : status;
  return { ok: true, status: 200, text: async () => JSON.stringify(body) };
};

const { resourcesView } = await import("../web/views/resources.js");
const { forgetSignature, hooks, ui, view } = await import("../web/lib/state.js");
const draw = async () => { forgetSignature(); await resourcesView(); };
hooks.refresh = draw;

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const press = async (name) => { buttons(name)[0].click(); await flush(); };
const buttons = (name) => view.all().filter((node) => node.tag === "button" && node.textContent === name);
const forms = () => view.all().filter((node) => node.tag === "form");
const input = (form, name) => form.all().find((node) => node.attrs.name === name);
async function submit(form, values) {
  for (const [name, value] of Object.entries(values)) input(form, name).value = value;
  for (const name of ["name", "source", "branch"]) form[name] = input(form, name);
  form.dispatchEvent({ type: "submit", target: form, preventDefault() {} });
  await flush();
}

test("the notes say to prefer a directory, store no credentials, and keep repositories read-only", async () => {
  await draw();
  const text = view.textContent;
  assert.match(text, /Prefer a local directory/);
  assert.match(text, /none are stored here/);
  assert.match(text, /read-only at \/context/);
  status.isolation = "host";
  await draw();
  assert.match(view.textContent, /A sibling snapshot rejects writes/);
  status.isolation = "docker";
  assert.ok(!view.all().some((node) => node.attrs.type === "password"), "no credential field");
});

test("skills are listed read-only, with the steps that get them", async () => {
  await draw();
  const table = view.all().find((node) => node.tag === "table");
  assert.match(table.textContent, /release-notes.*Use for user-visible changes\.Build/);
  assert.ok(!table.all().some((node) => node.tag === "button" || node.tag === "input"));
  assert.ok(view.all().some((node) => node.tag === "a" && node.attrs.href === "#/skills"));
});

test("a repository is added: a directory as path, a git URL as url", async () => {
  writes.length = 0;
  await draw();
  await press("Add");
  await submit(forms()[0], { name: "sdk", source: "~/work/sdk", branch: "" });
  assert.deepEqual(writes.pop(), { add_context: { name: "sdk", path: "~/work/sdk", branch: "" } });
  assert.equal(ui.resources.form, "", "the form closes once saved");
  assert.match(view.textContent, /sdk/);

  await press("Add");
  await submit(forms()[0], { name: "api", source: "git@gitlab.com:acme/api.git", branch: "dev" });
  assert.deepEqual(writes.pop(), { add_context: { name: "api", url: "git@gitlab.com:acme/api.git", branch: "dev" } });
});

test("a repository is edited from its saved values, and a refusal stays under the form", async () => {
  await draw();
  await press("Edit");
  const form = forms()[0];
  assert.deepEqual(["name", "source", "branch"].map((name) => input(form, name).value), ["lib", "~/lib", "main"], "the saved path, not the resolved one");

  refuse = "context \"lib\" url carries credentials; use a local directory or the host's git credentials";
  await submit(form, { source: "https://u:p@example.test/lib.git" });
  assert.deepEqual(writes.pop(), { edit_context: { name: "lib", entry: { name: "lib", url: "https://u:p@example.test/lib.git", branch: "main" } } });
  assert.equal(ui.resources.form, "lib", "the form stays open");
  assert.match(form.textContent, /carries credentials/);
  assert.equal(input(form, "source").value, "https://u:p@example.test/lib.git", "what was typed stays");

  await submit(form, { source: "~/lib", branch: "next" });
  assert.deepEqual(writes.pop(), { edit_context: { name: "lib", entry: { name: "lib", path: "~/lib", branch: "next" } } });
  assert.equal(ui.resources.form, "");
});

test("a sibling child is declared as child:id, and a remote one shows its note", async () => {
  writes.length = 0;
  await draw();
  await press("Add");
  await submit(forms()[0], { name: "web", source: "child:web", branch: "main" });
  assert.deepEqual(writes.pop(), { add_context: { name: "web", child: "web" } });

  status.context = [...status.context, { name: "far", source: "child:far", child: "far", seen_at: "", note: "sibling \"far\" is on other; only a sibling on this machine can be mounted", error: "", commit: "" }];
  await draw();
  assert.match(view.textContent, /Not mounted/);
  assert.match(view.textContent, /only a sibling on this machine can be mounted/);
  assert.equal(ui.resources.form, "");
});

test("a repository is removed after a confirmation", async () => {
  await draw();
  await press("Edit");
  confirmed = false;
  const before = writes.length;
  await press("Remove");
  assert.equal(writes.length, before, "nothing is sent without the confirmation");
  confirmed = true;
  await press("Remove");
  assert.deepEqual(writes.pop(), { remove_context: "lib" });
  assert.ok(!status.context.some((entry) => entry.name === "lib"));
  assert.equal(ui.resources.form, "");
});
