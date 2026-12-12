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
  getAttribute(key) { return key in this.attrs ? this.attrs[key] : null; }
  setAttribute(key, value) { this.attrs[key] = String(value); }
  removeAttribute(key) { delete this.attrs[key]; }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  dispatchEvent(event) {
    for (const fn of this.listeners[event.type] ?? []) fn(event);
    this.parent?.dispatchEvent?.(event);
  }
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
// The page draws whatever suggestions the server sends; this one stands in for any.
const github = { id: "github-issues", title: "Check GitHub issues every 15 minutes", cron: "*/15 * * * *", def: "import_github_issues", args: { project: "acme/widgets", label: "factory", trusted_authors: "", write_back: "no" }, worker: "host", enabled: false };
const choices = {
  flows: [
    { name: "security_audit", params: ["profile", "scope"], agent: true }, { name: "build", params: [], agent: true },
    { name: "import_github_issues", params: ["project", "label", "trusted_authors", "write_back"], agent: false },
    { name: "run_command", params: ["command"], agent: false },
  ],
  suggestions: [github],
};
globalThis.fetch = async (url, options) => {
  const respond = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
  if (options?.method === "POST") {
    const body = JSON.parse(options.body);
    sent.push([url, body]);
    return refuse ? respond(409, { error: refuse }) : respond(200, { schedules });
  }
  if (url === "/api/schedules") return respond(200, { schedules, ...choices });
  if (url === "/api/status") return respond(200, { needs_you: [], setup: [], usage: { state: "ok" }, budget: {}, clone: {}, paused: false, policy: {}, config_file: "factory.json" });
  return respond(200, {});
};

const { schedulesView } = await import("../web/views/schedules.js");
const { hooks, ui, view } = await import("../web/lib/state.js");
hooks.refresh = async () => schedulesView();

const flush = () => new Promise((resolve) => setTimeout(resolve, 20));
const byId = (id) => view.querySelector(`#${id}`);
const text = (node) => node.textContent;
const nightly = { id: "nightly", title: "Nightly", cron: "30 1 * * *", def: "run_command", args: { command: "npm test" }, enabled: true, next_run_at: null, last: null, running: false };
const audit = { id: "security", title: "Security audit", cron: "0 2 * * *", def: "security_audit", args: { profile: "quick" }, enabled: true, next_run_at: null, last: null, running: false };

test("New schedule opens a form with the flow dropdown, its args, and the cron builder", async () => {
  schedules = [];
  ui.scheduleForm = null;
  await schedulesView();
  assert.ok(text(view).includes("No schedules."));
  view.querySelectorAll("button").find((node) => text(node) === "New schedule").fire("click");
  await flush();
  assert.deepEqual(byId("sched-flow").children.map((node) => node.value), ["security_audit", "build", "import_github_issues", "run_command"]);
  assert.equal(byId("sched-enabled").checked, true, "a new schedule starts enabled");
  assert.deepEqual(view.querySelectorAll("input").filter((node) => node.attrs["data-arg"]).map((node) => node.attrs["data-arg"]), ["profile", "scope"]);
  assert.ok(byId("cron-preset"));
  assert.equal(byId("sched-worker").value, "agent", "the agent worker is the default");
  assert.match(text(view), /Calls an agent: waits for capacity/);
});

test("adding a flow schedule sends def, args and cron, then closes the form", async () => {
  sent = [];
  byId("sched-title").value = "Weekly audit";
  byId("cron-preset").value = "weekdays";
  byId("cron-preset").fire("change");
  view.querySelectorAll("input").find((node) => node.attrs["data-arg"] === "profile").value = "deep";
  view.querySelector("form").fire("submit");
  await flush();
  assert.deepEqual(sent, [["/api/schedules", { title: "Weekly audit", cron: "0 2 * * 1-5", def: "security_audit", args: { profile: "deep" }, enabled: true, id: "weekly-audit" }]]);
  assert.equal(ui.scheduleForm, null);
  assert.equal(view.querySelector("form"), null);
});

test("a schedule on the host worker sends worker host, and the note says it calls no agent", async () => {
  sent = [];
  ui.scheduleForm = { id: "" };
  await schedulesView();
  byId("sched-flow").value = "run_command";
  byId("sched-flow").fire("change");
  assert.match(text(view), /Calls no agent: starts on time and is free/);
  byId("arg-command").value = "npm run lint";
  byId("sched-worker").value = "host";
  byId("sched-title").value = "Lint";
  view.querySelector("form").fire("submit");
  await flush();
  assert.deepEqual(sent[0][1], { title: "Lint", cron: "0 2 * * *", def: "run_command", args: { command: "npm run lint" }, enabled: true, worker: "host", id: "lint" });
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

test("a refusal of a flow argument shows under that argument", async () => {
  ui.scheduleForm = { id: "", preset: { ...github, args: { ...github.args, project: "../x" } } };
  await schedulesView();
  refuse = "project must be a GitHub owner/repo, such as acme/widgets.";
  view.querySelector("form").fire("submit");
  await flush();
  refuse = null;
  const project = view.querySelectorAll("input").find((node) => node.attrs["data-arg"] === "project");
  assert.equal(text(project.nextElementSibling), "project must be a GitHub owner/repo, such as acme/widgets.");
  assert.equal(project.value, "../x");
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
  assert.deepEqual(sent, [["/api/schedules/security", { title: "Security audit", cron: "0 6 * * 1", def: "security_audit", args: { profile: "quick" }, enabled: true }]]);
});

test("editing a schedule opens on its flow, its worker and its args", async () => {
  ui.scheduleForm = { id: "nightly" };
  await schedulesView();
  assert.equal(byId("sched-flow").value, "run_command");
  assert.equal(byId("sched-worker").value, "agent");
  assert.equal(byId("arg-command").value, "npm test");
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
  byId("arg-command").value = "npm run lint";
  assert.equal(esc().handled, false);
  ui.scheduleForm = null;
});

test("Cancel's Esc hint follows the schedule form's dirty() flag", async () => {
  const { buildCommands } = await import("../web/views/commands.js");
  hooks.commands = buildCommands();
  schedules = [nightly];
  ui.scheduleForm = { id: "nightly" };
  await schedulesView();
  const cancel = view.querySelector("[data-cancel]");
  const hint = cancel.all().find((node) => node.tag === "kbd");
  assert.equal(hint.className, "key-hint");
  assert.equal(cancel.attrs.title, "Cancel (Esc)");
  const field = byId("arg-command");
  field.value = "npm run lint";
  field.dispatchEvent({ type: "input" });
  assert.ok(hint.className.split(/\s+/).includes("off"));
  assert.equal(cancel.attrs.title, "Cancel (Esc off)");
  assert.equal(cancel.attrs["aria-label"], "Cancel (Esc off)");
  field.value = nightly.args.command;
  field.dispatchEvent({ type: "input" });
  assert.equal(hint.className, "key-hint");
  assert.equal(cancel.attrs.title, "Cancel (Esc)");
  assert.ok(!("aria-label" in cancel.attrs));
  ui.scheduleForm = null;
});

test("the page has no connectors, and a suggestion fills the add form, disabled, until Save adds it", async () => {
  schedules = [];
  sent = [];
  ui.scheduleForm = null;
  await schedulesView();
  assert.doesNotMatch(text(view), /connector/i);
  assert.match(text(view), /Suggested/);
  view.querySelector('[data-suggest="github-issues"]').fire("click");
  await flush();
  assert.deepEqual(sent, [], "a click only opens the form");
  assert.equal(byId("sched-title").value, "Check GitHub issues every 15 minutes");
  assert.equal(byId("sched-id").value, "github-issues");
  assert.equal(byId("sched-flow").value, "import_github_issues");
  assert.equal(byId("sched-worker").value, "host");
  const arg = (name) => view.querySelectorAll("input").find((node) => node.attrs["data-arg"] === name).value;
  assert.deepEqual([arg("project"), arg("label"), arg("write_back")], ["acme/widgets", "factory", "no"]);
  assert.equal(byId("cron-raw").value, "*/15 * * * *");
  assert.equal(byId("sched-enabled").checked, false, "Enabled is off");
  assert.equal(view.querySelector('[data-suggest="github-issues"]'), null, "the list makes room for the form");
  view.querySelector("form").fire("submit");
  await flush();
  assert.deepEqual(sent, [["/api/schedules", {
    title: "Check GitHub issues every 15 minutes", cron: "*/15 * * * *", def: "import_github_issues",
    args: { project: "acme/widgets", label: "factory", write_back: "no" }, enabled: false, worker: "host", id: "github-issues",
  }]]);
  assert.equal(ui.scheduleForm, null);
});

test("without suggestions the Suggested list is not drawn", async () => {
  const kept = choices.suggestions;
  choices.suggestions = [];
  ui.scheduleForm = null;
  await schedulesView();
  assert.doesNotMatch(text(view), /Suggested/);
  choices.suggestions = kept;
});

test("Run now sits inside More; More is the only visible row action", async () => {
  schedules = [nightly];
  ui.scheduleForm = null;
  await schedulesView();
  const more = view.querySelectorAll("details").find((node) => node.className === "menu actions");
  assert.ok(more);
  assert.equal(text(more.querySelector("summary")), "☰");
  assert.match(more.querySelector("summary").getAttribute("aria-label"), /^More for /);
  const run = more.querySelectorAll("button").find((node) => text(node) === "Run now");
  assert.ok(run, "Run now is under More");
  assert.ok(more.querySelectorAll("button").some((node) => text(node) === "Edit"));
  assert.ok(more.querySelectorAll("button").some((node) => text(node) === "Delete"));
  assert.equal(
    view.querySelectorAll("button").filter((node) => text(node) === "Run now" && !more.all().includes(node)).length,
    0,
    "no free-standing Run now",
  );
});

test("Run now on a Ship schedule queues the ship: no run id comes back, and the page says it is queued", async () => {
  const ship = { id: "ship", title: "Ship every hour", cron: "0 * * * *", def: "ship", args: {}, enabled: false, next_run_at: null, last: null, running: false };
  schedules = [ship];
  sent = [];
  ui.scheduleForm = null;
  await schedulesView();
  assert.match(text(view), /ship\(\)/);
  view.querySelectorAll("button").find((node) => text(node) === "Run now").fire("click");
  await flush();
  assert.deepEqual(sent, [["/api/schedules/ship/run", {}]]);
  assert.equal(text(slots.toast), "Ship queued");
  assert.equal(text(slots["page-error"]), "", "no error for a run without a run id");

  // Queued, then running: the server marks it running, so Run now goes away.
  schedules = [{ ...ship, running: true, last: { at: new Date().toISOString(), run_id: "", status: "refused", summary: "ship refused: your checkout has uncommitted changes" } }];
  await schedulesView();
  assert.ok(!view.querySelectorAll("button").some((node) => text(node) === "Run now"));
  assert.match(text(view), /Refused.*ship refused: your checkout has uncommitted changes/);
});

test("the Last run tag is the same tag the Runs page shows, for every status", async () => {
  const { runChip } = await import("../web/lib/format.js");
  const tag = (node) => `${node.className}|${node.all().map((child) => child.className).join(",")}|${text(node)}`;
  for (const status of ["succeeded", "failed", "interrupted", "cancelled", "running"]) {
    schedules = [{ ...nightly, last: { at: new Date().toISOString(), run_id: "r1", status, summary: "done" } }];
    ui.scheduleForm = null;
    await schedulesView();
    const cell = view.querySelectorAll("td")[4];
    const shown = cell.all().find((node) => node.className.split(/\s+/).includes("run-status"));
    assert.ok(shown, `${status} has the run-status class`);
    assert.equal(tag(shown), tag(runChip(status)), status);
  }
});
