// The Schedules page: add, edit and delete from the form against the API
// (stubbed), with server refusals shown under the field. Drawn by the real
// view on a small fake DOM (there is no browser in the test suite).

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
    this.tag = tag; this.children = []; this.attrs = {}; this.listeners = {}; this.parent = null; this.value = ""; this.className = ""; this.hidden = false; this.checked = false;
  }
  get classList() { return { contains: (name) => this.className.split(/\s+/).includes(name), add() {}, remove() {} }; }
  get dataset() { return { keep: this.attrs["data-keep"] }; }
  get id() { return this.attrs.id ?? ""; }
  get textContent() { return this.children.map((child) => child.textContent).join(""); }
  get nextElementSibling() {
    const list = this.parent?.children.filter((child) => child instanceof Element) ?? [];
    return list[list.indexOf(this) + 1] ?? null;
  }
  set textContent(value) { this.children = []; this.append(new Text(value)); }
  append(...nodes) { for (const node of nodes) { node.parent = this; this.children.push(node); } }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  after(node) { node.parent = this.parent; this.parent.children.splice(this.parent.children.indexOf(this) + 1, 0, node); }
  remove() { this.parent.children.splice(this.parent.children.indexOf(this), 1); }
  setAttribute(key, value) { this.attrs[key] = String(value); }
  removeAttribute(key) { delete this.attrs[key]; }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  fire(type, extra = {}) { for (const fn of this.listeners[type] ?? []) fn({ type, target: this, preventDefault() {}, ...extra }); }
  click() { this.fire("click"); }
  closest(tag) { for (let node = this; node; node = node.parent) if (node.tag === tag) return node; return null; }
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
globalThis.document = { createElement: (tag) => new Element(tag), createElementNS: (ns, tag) => new Element(tag), createTextNode: (text) => new Text(text), getElementById: (id) => slots[id] ?? null, activeElement: null };
globalThis.window = { scrollY: 0, scrollTo() {} };
globalThis.location = { hash: "#/schedules" };
globalThis.localStorage = { getItem: () => "0", setItem() {} };

let schedules = [];
let sent = [];
let refuse = null;
const choices = { flows: [{ name: "security_audit", params: ["profile", "scope"] }, { name: "build", params: [] }], commands: true };
globalThis.fetch = async (url, options) => {
  const respond = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
  if (options?.method === "POST") {
    const body = JSON.parse(options.body);
    sent.push([url, body]);
    return refuse ? respond(409, { error: refuse }) : respond(200, { schedules });
  }
  if (url === "/api/schedules") return respond(200, { schedules, ...choices });
  if (url === "/api/connectors") return respond(200, { connectors: [] });
  if (url === "/api/status") return respond(200, { needs_you: [], setup: [], usage: { state: "ok" }, budget: {}, clone: {}, paused: false, policy: {}, config_file: "factory.json" });
  return respond(200, {});
};

const { schedulesView } = await import("../web/views/schedules.js");
const { hooks, ui, view } = await import("../web/lib/state.js");
hooks.refresh = async () => schedulesView();

const flush = () => new Promise((resolve) => setTimeout(resolve, 20));
const byId = (id) => view.querySelector(`#${id}`);
const text = (node) => node.textContent;
const nightly = { id: "nightly", title: "Nightly", cron: "30 1 * * *", command: "npm test", enabled: true, next_run_at: null, last: null, running: false };
const audit = { id: "security", title: "Security audit", cron: "0 2 * * *", def: "security_audit", args: { profile: "quick" }, enabled: true, next_run_at: null, last: null, running: false };

test("New schedule opens a form with the flow dropdown, its args, and the cron builder", async () => {
  schedules = [];
  ui.scheduleForm = null;
  await schedulesView();
  assert.ok(text(view).includes("No schedules."));
  view.querySelectorAll("button").find((node) => text(node) === "New schedule").fire("click");
  await flush();
  assert.deepEqual(byId("sched-flow").children.map((node) => node.value), ["security_audit", "build"]);
  assert.deepEqual(view.querySelectorAll("input").filter((node) => node.attrs["data-arg"]).map((node) => node.attrs["data-arg"]), ["profile", "scope"]);
  assert.ok(byId("cron-preset"));
  assert.equal(byId("sched-command").hidden, true);
});

test("adding a flow schedule sends def, args and cron, then closes the form", async () => {
  sent = [];
  byId("sched-title").value = "Weekly audit";
  byId("cron-preset").value = "weekdays";
  byId("cron-preset").fire("change");
  view.querySelectorAll("input").find((node) => node.attrs["data-arg"] === "profile").value = "deep";
  view.querySelector("form").fire("submit");
  await flush();
  assert.deepEqual(sent, [["/api/schedules", { title: "Weekly audit", cron: "0 2 * * 1-5", def: "security_audit", args: { profile: "deep" }, id: "weekly-audit" }]]);
  assert.equal(ui.scheduleForm, null);
  assert.equal(view.querySelector("form"), null);
});

test("a command schedule sends the command, and notes the sandbox", async () => {
  sent = [];
  ui.scheduleForm = { id: "" };
  await schedulesView();
  byId("sched-kind").value = "command";
  byId("sched-kind").fire("change");
  assert.match(text(view), /worker sandbox/);
  byId("sched-command").value = "npm run lint";
  byId("sched-title").value = "Lint";
  view.querySelector("form").fire("submit");
  await flush();
  assert.deepEqual(sent[0][1], { title: "Lint", cron: "0 2 * * *", command: "npm run lint", id: "lint" });
});

test("a server refusal shows under the field it names, and keeps the form as typed", async () => {
  ui.scheduleForm = { id: "" };
  await schedulesView();
  byId("sched-title").value = "Bad";
  byId("cron-raw").value = "61 * * * *";
  byId("cron-raw").fire("input");
  refuse = 'minute field out of range (0-59): "61"';
  view.querySelector("form").fire("submit");
  await flush();
  refuse = null;
  const error = byId("cron-raw").nextElementSibling;
  assert.ok(error.classList.contains("field-error"));
  assert.match(text(error), /out of range/);
  assert.equal(byId("sched-title").value, "Bad");
  assert.ok(view.querySelector("form"), "the form stays open");
  ui.scheduleForm = null;
});

test("editing fills the form from the schedule and sends the changes to its id", async () => {
  schedules = [audit, nightly];
  sent = [];
  ui.scheduleForm = null;
  await schedulesView();
  view.querySelector('[data-edit="security"]').fire("click");
  await flush();
  assert.equal(byId("sched-title").value, "Security audit");
  assert.equal(byId("sched-flow").value, "security_audit");
  assert.equal(byId("cron-preset").value, "daily");
  assert.equal(byId("cron-raw").value, "0 2 * * *");
  assert.equal(view.querySelectorAll("input").find((node) => node.attrs["data-arg"] === "profile").value, "quick");
  byId("cron-raw").value = "0 6 * * 1";
  byId("cron-raw").fire("input");
  view.querySelector("form").fire("submit");
  await flush();
  assert.deepEqual(sent, [["/api/schedules/security", { title: "Security audit", cron: "0 6 * * 1", def: "security_audit", args: { profile: "quick" } }]]);
});

test("editing a command schedule opens on Command with its text", async () => {
  ui.scheduleForm = { id: "nightly" };
  await schedulesView();
  assert.equal(byId("sched-command").value, "npm test");
  assert.equal(byId("sched-flow").hidden, true);
  ui.scheduleForm = null;
});

test("Delete asks first, then removes the schedule through the API", async () => {
  schedules = [nightly];
  sent = [];
  await schedulesView();
  globalThis.confirm = () => false;
  view.querySelector('[data-delete="nightly"]').fire("click");
  await flush();
  assert.deepEqual(sent, []);
  globalThis.confirm = (question) => { assert.match(question, /Nightly/); return true; };
  view.querySelector('[data-delete="nightly"]').fire("click");
  await flush();
  assert.deepEqual(sent, [["/api/schedules/nightly/delete", {}]]);
});

test("Esc cancels the schedule form when nothing was typed, and leaves a changed form alone", async () => {
  const { buildCommands } = await import("../web/views/commands.js");
  const { matchKey } = await import("../web/lib/shortcuts.js");
  hooks.commands = buildCommands();
  const esc = () => matchKey(hooks.commands, { key: "Escape", target: { tagName: "BODY" } });
  schedules = [nightly];
  ui.scheduleForm = { id: "" };
  await schedulesView();
  const cancel = view.querySelector("[data-cancel]");
  assert.ok(cancel.all().some((node) => node.tag === "kbd" && node.textContent === "Esc"));
  byId("sched-title").value = "Draft";
  assert.equal(esc().handled, false);
  assert.ok(ui.scheduleForm);
  byId("sched-title").value = "";
  const result = esc();
  assert.equal(result.command.id, "cancel");
  result.command.run();
  assert.equal(ui.scheduleForm, null);
  await flush();
  assert.equal(view.querySelector("form"), null);
  assert.equal(esc().handled, false);
});

test("Esc on an unedited edit form cancels; an edited one does not", async () => {
  const { matchKey } = await import("../web/lib/shortcuts.js");
  const esc = () => matchKey(hooks.commands, { key: "Escape", target: { tagName: "TEXTAREA" } });
  ui.scheduleForm = { id: "nightly" };
  await schedulesView();
  assert.equal(esc().command.id, "cancel");
  byId("sched-command").value = "npm run lint";
  assert.equal(esc().handled, false);
  ui.scheduleForm = null;
});
