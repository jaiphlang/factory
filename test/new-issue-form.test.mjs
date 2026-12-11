// The New issue form, drawn by the real issue view on a small fake DOM
// (there is no browser in the test suite) with the API stubbed.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
  getAttribute(key) { return key in this.attrs ? this.attrs[key] : null; }
  setAttribute(key, value) { this.attrs[key] = String(value); }
  removeAttribute(key) { delete this.attrs[key]; }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  dispatchEvent(event) {
    for (const fn of this.listeners[event.type] ?? []) fn(event);
    this.parent?.dispatchEvent?.(event);
  }
  click() { this.dispatchEvent({ type: "click" }); }
  focus() {}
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
globalThis.location = { hash: "#/issues" };
globalThis.localStorage = { getItem: () => "0", setItem() {} };

globalThis.fetch = async (url) => {
  const body = url === "/api/issues" ? { issues: [] }
    : url === "/api/status" ? { needs_you: [], setup: [], usage: { state: "ok" }, budget: {}, clone: {}, paused: false, policy: {} }
    : {};
  return { ok: true, status: 200, text: async () => JSON.stringify(body) };
};

const { issuesView } = await import("../web/views/issues.js");
const { view, ui, forgetSignature, hooks, arriveAtIssues } = await import("../web/lib/state.js");

test("the New issue form is a message box with an approve-green Send button", async () => {
  ui.newIssue = true;
  await issuesView();
  assert.equal(view.querySelector("#title"), null);
  assert.ok(view.querySelector("#body").classList.contains("edge-approve"));
  const hints = view.querySelectorAll("div").filter((node) => node.className === "hint");
  assert.equal(hints.length, 1);
  assert.match(hints[0].textContent, /Drop or paste images.*Refer to other issues by id, like I-0042\./);
  const send = view.querySelector('[data-cmd="send-issue"]');
  assert.ok(send.textContent.startsWith("Send"));
  assert.ok("data-primary" in send.attrs);
  assert.ok(send.classList.contains("btn-approve"));
  assert.ok(send.all().some((node) => node.tag === "svg"));
  const filled = view.all().filter((node) => node.tag === "button" && node.classList.contains("primary"));
  assert.equal(filled.length, 0);
});

test("the action row is Send, Cancel, Attach patch, then a Create another box checked by default", async () => {
  ui.newIssue = true;
  ui.createAnother = true;
  await issuesView();
  const row = view.querySelector("form").all().find((node) => node.classList.contains("actions"));
  const kids = row.children.filter((node) => node instanceof Element && !("hidden" in node.attrs));
  assert.deepEqual(kids.map((node) => node.tag), ["button", "button", "button", "label"]);
  assert.ok(kids[0].textContent.startsWith("Send"));
  assert.ok(kids[1].textContent.startsWith("Cancel"));
  assert.ok("data-cancel" in kids[1].attrs);
  assert.equal(kids[2].textContent, "Attach patch");
  assert.equal(kids[3].textContent, "Create another");
  assert.ok("checked" in kids[3].querySelector("input").attrs);
});

test("an attached patch is sent with its file name, and the message becomes optional", async () => {
  let sent = null;
  const real = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (options?.method === "POST") sent = JSON.parse(options.body);
    return options?.method === "POST" ? { ok: true, status: 200, text: async () => JSON.stringify({ id: "I-0101" }) } : real(url, options);
  };
  ui.newIssue = true;
  ui.createAnother = true;
  await issuesView();
  const form = view.querySelector("form");
  const input = form.querySelector("#patch");
  assert.equal(input.attrs.accept, ".patch,.diff");
  input.files = [{ name: "fix.patch", text: async () => "diff --git a/x b/x\n" }];
  input.dispatchEvent({ type: "change" });
  assert.equal(form.querySelector('[data-cmd="attach-patch"]').textContent, "Patch: fix.patch");
  assert.equal(form.querySelector("#body").required, false);
  form.reset = () => { input.files = []; };
  form.dispatchEvent({ type: "submit", target: form, preventDefault() {} });
  await new Promise((resolve) => setTimeout(resolve, 20));
  globalThis.fetch = real;
  assert.deepEqual([sent.body, sent.patch, sent.name], ["", "diff --git a/x b/x\n", "fix.patch"]);
  assert.equal(form.querySelector('[data-cmd="attach-patch"]').textContent, "Attach patch");
  assert.equal(form.querySelector("#body").required, true);
});

for (const another of [true, false]) {
  test(`sending with Create another ${another ? "checked stays on the form" : "unchecked opens the issue"}`, async () => {
    const real = globalThis.fetch;
    globalThis.fetch = async (url, options) => (options?.method === "POST"
      ? { ok: true, status: 200, text: async () => JSON.stringify({ id: "I-0099", title: "The original request" }) }
      : real(url, options));
    ui.newIssue = true;
    ui.createAnother = another;
    location.hash = "#/issues";
    await issuesView();
    const form = view.querySelector("form");
    form.querySelector("#body").value = "hello";
    form.reset = () => { form.querySelector("#body").value = ""; };
    form.dispatchEvent({ type: "submit", target: form, preventDefault() {} });
    await new Promise((resolve) => setTimeout(resolve, 20));
    globalThis.fetch = real;
    assert.equal(ui.newIssue, another);
    assert.ok(!view.all().some((node) => /Created/.test(node.textContent)));
    const toastNode = slots.toast;
    if (another) {
      assert.equal(toastNode.textContent, "Created I-0099 The original request");
      const link = toastNode.querySelector("a");
      assert.equal(link.attrs.href, "#/issue/I-0099");
      assert.equal(link.textContent, "I-0099");
      assert.equal(toastNode.querySelectorAll("a").length, 1);
    } else assert.equal(toastNode.textContent, "Sent");
    assert.equal(location.hash, another ? "#/issues" : "#/issue/I-0099");
  });
}

test("the form has a labelled Suggested safety picker next to Priority, unset by default, and sends the chosen value", async () => {
  let sent = null;
  const real = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (options?.method === "POST") sent = JSON.parse(options.body);
    return options?.method === "POST" ? { ok: true, status: 200, text: async () => JSON.stringify({ id: "I-0102" }) } : real(url, options);
  };
  ui.newIssue = true;
  ui.createAnother = true;
  forgetSignature();
  await issuesView();
  const form = view.querySelector("form");
  const picker = form.querySelector("#suggested-safety");
  assert.equal(picker.tag, "select");
  assert.ok(form.querySelectorAll("label").some((node) => node.attrs.for === "suggested-safety" && node.textContent === "Suggested safety"));
  const row = form.all().find((node) => node.className.split(/\s+/).includes("field-pair"));
  assert.ok(row.querySelector("#priority"));
  assert.equal(form.all().filter((node) => node.className.split(/\s+/).includes("fields")).length, 0);
  const items = row.children.filter((node) => node.className === "pair-item");
  assert.equal(items.length, 2);
  const actions = form.all().find((node) => node.className.split(/\s+/).includes("actions"));
  assert.ok(actions);
  const css = readFileSync(new URL("../web/styles.css", import.meta.url), "utf8");
  assert.match(css, /\.field-pair \{[^}]*gap: var\(--space-8\)/);
  assert.match(css, /\.field-pair > \.pair-item \{[^}]*width: 12rem/);
  assert.doesNotMatch(css, /form-actions/);
  assert.ok(row.querySelector("#suggested-safety"));
  const options = picker.children.map((node) => [node.value, node.textContent, "selected" in node.attrs]);
  assert.equal(options[0][0], "");
  assert.equal(options[0][1], "Not set");
  assert.equal(options[0][2], true);
  assert.deepEqual(options.slice(1).map((entry) => [entry[0], entry[1], entry[2]]), Array.from({ length: 10 }, (_, i) => [String(i + 1), String(i + 1), false]));
  form.querySelector("#body").value = "hello";
  form.reset = () => {};
  form.dispatchEvent({ type: "submit", target: form, preventDefault() {} });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal("suggested_safety" in sent, false);
  picker.value = "7";
  form.dispatchEvent({ type: "submit", target: form, preventDefault() {} });
  await new Promise((resolve) => setTimeout(resolve, 20));
  globalThis.fetch = real;
  assert.equal(sent.suggested_safety, 7);
  picker.value = "";
});

test("the Created toast shows a title with HTML as text, and a long title stays one line", async () => {
  const title = `<img src=x onerror=alert(1)> & <b>hi</b> ${"word ".repeat(80).trim()}`;
  const real = globalThis.fetch;
  globalThis.fetch = async (url, options) => (options?.method === "POST"
    ? { ok: true, status: 200, text: async () => JSON.stringify({ id: "I-0200", title }) }
    : real(url, options));
  ui.newIssue = true;
  ui.createAnother = true;
  location.hash = "#/issues";
  await issuesView();
  const form = view.querySelector("form");
  form.querySelector("#body").value = title;
  form.reset = () => { form.querySelector("#body").value = ""; };
  form.dispatchEvent({ type: "submit", target: form, preventDefault() {} });
  await new Promise((resolve) => setTimeout(resolve, 20));
  globalThis.fetch = real;
  const toastNode = slots.toast;
  const link = toastNode.querySelector("a");
  assert.equal(link.attrs.href, "#/issue/I-0200");
  assert.equal(link.textContent, "I-0200");
  assert.equal(toastNode.querySelectorAll("a").length, 1);
  assert.equal(toastNode.querySelector("img"), null);
  assert.equal(toastNode.querySelector("b"), null);
  const rest = toastNode.querySelector("span");
  assert.equal(rest.className, "toast-title");
  assert.equal(rest.textContent, title);
  assert.ok(rest.children[0] instanceof Text);
  assert.equal(toastNode.textContent, `Created I-0200 ${title}`);
  const css = readFileSync(new URL("../web/styles.css", import.meta.url), "utf8");
  assert.match(css, /#toast \{[^}]*overflow: hidden;[^}]*text-overflow: ellipsis;[^}]*white-space: nowrap/);
});

test("the Created toast uses the first line of the message when the API returns no title", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async (url, options) => (options?.method === "POST"
    ? { ok: true, status: 200, text: async () => JSON.stringify({ id: "I-0098" }) }
    : real(url, options));
  ui.newIssue = true;
  ui.createAnother = true;
  await issuesView();
  const form = view.querySelector("form");
  form.querySelector("#body").value = "First line of the request\nmore";
  form.reset = () => { form.querySelector("#body").value = ""; };
  form.dispatchEvent({ type: "submit", target: form, preventDefault() {} });
  await new Promise((resolve) => setTimeout(resolve, 20));
  globalThis.fetch = real;
  assert.equal(slots.toast.textContent, "Created I-0098 First line of the request");
  assert.equal(slots.toast.querySelector("a").attrs.href, "#/issue/I-0098");
});

test("the form has a labelled Priority picker, medium by default, and sends what is picked", async () => {
  let sent = null;
  const real = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (options?.method === "POST") sent = JSON.parse(options.body);
    return options?.method === "POST" ? { ok: true, status: 200, text: async () => JSON.stringify({ id: "I-0100" }) } : real(url, options);
  };
  ui.newIssue = true;
  ui.createAnother = true;
  forgetSignature();
  await issuesView();
  const form = view.querySelector("form");
  const picker = form.querySelector("#priority");
  assert.equal(picker.tag, "select");
  assert.ok(form.querySelectorAll("label").some((node) => node.attrs.for === "priority" && node.textContent === "Priority"));
  const options = picker.children.map((node) => [node.value, node.textContent, "selected" in node.attrs]);
  assert.deepEqual(options, [["very high", "Very high", false], ["high", "High", false], ["medium", "Medium", true], ["low", "Low", false], ["lowest", "Lowest", false]]);
  form.querySelector("#body").value = "hello";
  picker.value = "high";
  form.reset = () => {};
  form.dispatchEvent({ type: "submit", target: form, preventDefault() {} });
  await new Promise((resolve) => setTimeout(resolve, 20));
  globalThis.fetch = real;
  assert.deepEqual(sent, { body: "hello", priority: "high" });
});

test("Esc cancels the New issue form when it is empty, and keeps a typed message", async () => {
  const { buildCommands } = await import("../web/views/commands.js");
  const { hooks } = await import("../web/lib/state.js");
  const { matchKey } = await import("../web/lib/shortcuts.js");
  hooks.commands = buildCommands();
  hooks.refresh = async () => { await issuesView(); };
  (await import("../web/lib/state.js")).forgetSignature();
  ui.newIssue = true;
  await issuesView();
  const cancel = view.querySelector("[data-cancel]");
  assert.ok(cancel.all().some((node) => node.tag === "kbd" && node.textContent === "Esc"));
  const esc = () => matchKey(hooks.commands, { key: "Escape", target: { tagName: "BODY" } });
  const form = view.querySelector("form");
  form.querySelector("#body").value = "draft";
  assert.equal(esc().handled, false);
  assert.equal(ui.newIssue, true);
  form.querySelector("#body").value = "";
  const result = esc();
  assert.equal(result.command.id, "cancel");
  result.command.run();
  assert.equal(ui.newIssue, false);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(esc().handled, false);
});

const cancelHint = () => {
  const cancel = view.querySelector("[data-cancel]");
  return { cancel, hint: cancel.all().find((node) => node.tag === "kbd") };
};

test("empty Needs you offers Show open and New issue", async () => {
  ui.newIssue = false;
  ui.listFilter = "you";
  forgetSignature();
  hooks.refresh = async () => { await issuesView(); };
  await issuesView();
  const empty = view.all().find((node) => node.className === "empty");
  assert.match(empty.textContent, /Nothing is waiting for you\./);
  const actions = empty.all().filter((node) => node.tag === "button");
  assert.deepEqual(actions.map((node) => node.textContent), ["Show open", "New issue"]);
  actions[0].click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(ui.listFilter, "open");
  const again = view.all().find((node) => node.className === "empty");
  assert.equal(again.textContent, "No issues here.");
  ui.listFilter = "you";
  forgetSignature();
  await issuesView();
  view.all().find((node) => node.tag === "button" && node.textContent === "New issue").click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(ui.newIssue, true);
  assert.ok(view.querySelector("#body"));
});

test("opening Issues from elsewhere closes the New issue form", async () => {
  ui.newIssue = true;
  ui.createAnother = false;
  ui.focusNewIssue = false;
  arriveAtIssues("floor/");
  assert.equal(ui.newIssue, false);
  assert.equal(ui.createAnother, true);
  forgetSignature();
  await issuesView();
  assert.equal(view.querySelector("#body"), null);
});

test("n from another page opens the New issue form after navigating to Issues", async () => {
  const { buildCommands } = await import("../web/views/commands.js");
  hooks.commands = buildCommands();
  hooks.refresh = async () => { await issuesView(); };
  location.hash = "#/floor";
  ui.newIssue = false;
  ui.focusNewIssue = false;
  const open = hooks.commands.find((command) => command.id === "new-issue");
  open.run();
  assert.equal(ui.newIssue, true);
  assert.equal(ui.focusNewIssue, true);
  assert.equal(location.hash, "#/issues");
  arriveAtIssues("floor/");
  assert.equal(ui.newIssue, true);
  forgetSignature();
  await issuesView();
  assert.ok(view.querySelector("#body"));
});

test("a poll redraw while the New issue form is open keeps it open", async () => {
  ui.newIssue = true;
  ui.createAnother = true;
  forgetSignature();
  await issuesView();
  assert.ok(view.querySelector("#body"));
  // A poll draws the same route again without arriving: nothing closes.
  forgetSignature();
  await issuesView();
  assert.ok(view.querySelector("#body"));
  assert.equal(ui.createAnother, true);
});

test("another station, a list tab or Issues again closes the form and keeps the message", async () => {
  const { goTo } = await import("../web/lib/state.js");
  const open = async () => {
    ui.newIssue = true;
    ui.focusNewIssue = false;
    forgetSignature();
    await issuesView();
  };
  // A pipeline station (another Issues route) is an arrival.
  await open();
  view.querySelector("#body").value = "half a thought";
  arriveAtIssues();
  assert.equal(ui.newIssue, false);
  assert.equal(ui.newIssueDraft, "half a thought");
  // Opening it again brings the message back.
  ui.newIssue = true;
  forgetSignature();
  await issuesView();
  assert.equal(view.querySelector("#body").value, "half a thought");
  assert.equal(ui.newIssueDraft, "");
  // A list tab closes it.
  view.all().find((node) => node.tag === "button" && node.attrs.role === "tab" && /^Open/.test(node.textContent)).click();
  assert.equal(ui.newIssue, false);
  // Issues again (nav link or g i) on Issues closes it and redraws without the network.
  await open();
  let redrawn = 0;
  const before = hooks.redraw;
  hooks.redraw = () => { redrawn += 1; };
  location.hash = "#/issues";
  goTo("#/issues");
  hooks.redraw = before;
  assert.equal(ui.newIssue, false);
  assert.equal(redrawn, 1);
  // Leave no message behind for the tests that follow.
  ui.newIssueDraft = "";
  forgetSignature();
  await issuesView();
});

test("Cancel's Esc hint is struck through while the New issue form holds typed text", async () => {
  const { buildCommands } = await import("../web/views/commands.js");
  const { hooks } = await import("../web/lib/state.js");
  hooks.commands = buildCommands();
  (await import("../web/lib/state.js")).forgetSignature();
  ui.newIssue = true;
  await issuesView();
  const { cancel, hint } = cancelHint();
  assert.equal(hint.textContent, "Esc");
  assert.equal(hint.className, "key-hint");
  assert.equal(cancel.attrs.title, "Cancel (Esc)");
  assert.equal(cancel.attrs["aria-keyshortcuts"], "Escape");
  assert.ok(!("aria-label" in cancel.attrs));
  const field = view.querySelector("#body");
  field.value = "draft";
  field.dispatchEvent({ type: "input" });
  assert.ok(hint.className.split(/\s+/).includes("off"));
  assert.equal(cancel.attrs.title, "Cancel (Esc off)");
  assert.equal(cancel.attrs["aria-label"], "Cancel (Esc off)");
  assert.ok(!("aria-keyshortcuts" in cancel.attrs));
  (await import("../web/lib/state.js")).forgetSignature();
  await issuesView();
  const painted = cancelHint();
  assert.ok(painted.hint.className.split(/\s+/).includes("off"));
  assert.equal(painted.cancel.attrs.title, "Cancel (Esc off)");
  const cleared = view.querySelector("#body");
  cleared.value = "";
  cleared.dispatchEvent({ type: "input" });
  assert.equal(painted.hint.className, "key-hint");
  assert.equal(painted.cancel.attrs.title, "Cancel (Esc)");
  assert.equal(painted.cancel.attrs["aria-keyshortcuts"], "Escape");
  assert.ok(!("aria-label" in painted.cancel.attrs));
});
