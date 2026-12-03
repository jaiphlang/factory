// The shared error and empty-state parts of the web UI, run on a small fake
// DOM (there is no browser in the test suite).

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
  get textContent() { return this.children.map((child) => child.textContent).join(""); }
  get nextElementSibling() {
    const list = this.parent?.children.filter((child) => child instanceof Element) ?? [];
    return list[list.indexOf(this) + 1] ?? null;
  }
  get id() { return this.attrs.id ?? ""; }
  append(...nodes) { for (const node of nodes) { node.parent = this; this.children.push(node); } }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  all() { return this.children.flatMap((child) => (child instanceof Element ? [child, ...child.all()] : [])); }
  matches(selector) {
    const attr = /^\[([\w-]+)(?:="(.*)")?\]$/.exec(selector);
    return attr ? (attr[2] === undefined ? attr[1] in this.attrs : this.attrs[attr[1]] === attr[2]) : this.tag === selector;
  }
  querySelector(selector) { return this.all().find((node) => node.matches(selector)) ?? null; }
  after(node) { node.parent = this.parent; this.parent.children.splice(this.parent.children.indexOf(this) + 1, 0, node); }
  remove() { this.parent.children.splice(this.parent.children.indexOf(this), 1); }
  setAttribute(key, value) { this.attrs[key] = String(value); }
  removeAttribute(key) { delete this.attrs[key]; }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  dispatchEvent(event) { for (const fn of this.listeners[event.type] ?? []) fn(event); }
}

const slots = {};
globalThis.Node = FakeNode;
globalThis.Event = class { constructor(type) { this.type = type; } };
globalThis.document = {
  createElement: (tag) => new Element(tag),
  createTextNode: (text) => new Text(text),
  getElementById: (id) => slots[id] ?? null,
};
slots["page-error"] = new Element("div");
slots.view = new Element("main");
slots.toast = new Element("div");

const { clearPageError, clearRefreshError, emptyState, failureText, fieldError, h, pageError } = await import("../web/lib/dom.js");
const { imageField } = await import("../web/lib/attach.js");

test("a field error is persistent, announced, and cleared when the user edits", () => {
  const form = h("div");
  const field = h("textarea");
  form.append(field);
  fieldError(field, "Name is too long");
  const node = field.nextElementSibling;
  assert.equal(node.attrs.role, "alert");
  assert.equal(node.textContent, "Name is too long");
  assert.equal(field.attrs["aria-invalid"], "true");
  assert.equal(field.attrs["aria-describedby"], node.id);

  fieldError(field, "Try again failed");
  assert.equal(form.children.length, 2);
  assert.equal(field.nextElementSibling.textContent, "Try again failed");

  field.dispatchEvent(new Event("input"));
  assert.equal(field.nextElementSibling, null);
  assert.equal(field.attrs["aria-invalid"], undefined);
});

test("a page error stays until dismissed", () => {
  pageError("Could not save");
  assert.match(slots["page-error"].textContent, /Could not save/);
  assert.equal(slots.toast.className, "");
  clearPageError();
  assert.equal(slots["page-error"].children.length, 0);
});

test("a refresh error is removed when the page recovers, an action error is not", () => {
  pageError("the ledger is unreadable. Try again, or reload.", true);
  assert.match(slots["page-error"].textContent, /Dismiss/);
  clearRefreshError();
  assert.equal(slots["page-error"].children.length, 0);
  pageError("Could not save");
  clearRefreshError();
  assert.match(slots["page-error"].textContent, /Could not save/);
});

test("the empty state is one line and an optional action", () => {
  const empty = emptyState("No runs yet.");
  assert.equal(empty.className, "empty");
  assert.equal(empty.textContent, "No runs yet.");
  assert.equal(emptyState("None.", h("button", {}, "Add")).children.length, 2);
});

test("a workflow load failure shows its one sentence, with the raw output behind Details", () => {
  const reason = "The workflows would not load in the workers: flows/chaos.jh uses FACTORY_CHAOS_CMD, which this installation does not grant; land the grant on its own first, pull it into your checkout and restart the factory, then retry.";
  const raw = `run land failed (exit 1)\n\nthe patch was not landed because the workflows would be invalid: ${reason}\n\nE_ENV_MISSING script default_command (/clone/flows/chaos.jh) uses FACTORY_CHAOS_CMD but it was not granted`;
  const [sentence, details] = failureText(raw);
  assert.equal(sentence.tag, "p");
  assert.equal(sentence.textContent, reason);
  assert.equal(details.tag, "details");
  assert.equal(details.attrs.open, undefined, "the raw output is collapsed");
  assert.equal(details.children[0].textContent, "Details");
  assert.equal(details.children[1].textContent, raw);

  const [plain] = failureText("def triage must take (id, title)");
  assert.equal(plain.tag, "pre", "any other failure is shown as it is");
});

test("a failed upload keeps the typed text and shows an inline error, not a toast", async () => {
  globalThis.FileReader = class {
    readAsDataURL() { this.result = "data:image/png;base64,AAAA"; this.onload(); }
  };
  globalThis.fetch = async () => ({ status: 500, ok: false, text: async () => JSON.stringify({ error: "disk full" }) });
  const wrap = imageField({ id: "t" });
  const field = wrap.children[0];
  field.value = "typed text";
  field.setSelectionRange = () => {};
  const files = [{ name: "a.png", type: "image/png" }];
  field.listeners.drop[0]({ dataTransfer: { files }, preventDefault() {} });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(field.value, "typed text");
  const error = field.nextElementSibling;
  assert.equal(error.attrs.role, "alert");
  assert.match(error.textContent, /a\.png: disk full/);
  assert.equal(slots.toast.className, "");
});

test("notices of every severity are all shown in the order they were posted, ties in the order given", async () => {
  const { placeNotices } = await import("../web/views/chrome.js");
  const posted = (node, postedAt) => Object.assign(node, { postedAt });
  const info = posted(h("div", { class: "notice notice-info" }, "note"), 3000);
  const warn = posted(h("div", { class: "notice notice-warning" }, "paused"), 1000);
  const bad = posted(h("div", { class: "notice notice-error" }, "sync failed"), 2000);
  const tie = posted(h("div", { class: "notice notice-error" }, "tie"), 2000);
  assert.deepEqual(placeNotices([info, tie, null, warn, bad]), [warn, tie, bad, info]);
});

test("the issue screen keeps spacing in the scale and no disabled action buttons", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../web/views/issue.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /style: "[^"]*\d+px/);
  assert.doesNotMatch(source, /disabled:/);
  assert.doesNotMatch(source, /\.catch\(\(\) => \{\}\)/);
});

test("the history note indent matches the feed content column", async () => {
  const { readFile } = await import("node:fs/promises");
  const css = await readFile(new URL("../web/styles.css", import.meta.url), "utf8");
  assert.match(css, /\.feed > li \{[^}]*grid-template-columns: 18px minmax\(0, 1fr\);[^}]*gap: var\(--space-12\)/);
  assert.match(css, /\.feed-compose \{[^}]*padding-left: calc\(18px \+ var\(--space-12\)\)/);
});

test("every page that shows notices uses the one placement helper", async () => {
  const { readFile } = await import("node:fs/promises");
  const chrome = await readFile(new URL("../web/views/chrome.js", import.meta.url), "utf8");
  assert.match(chrome, /return placeNotices\(\[\.\.\.out, \.\.\.extra\]/);
  assert.doesNotMatch(chrome, /oneBanner/);
  for (const name of ["settings", "flows", "schedules", "factories", "resources", "skills", "issue", "issues", "floor"]) {
    const source = await readFile(new URL(`../web/views/${name}.js`, import.meta.url), "utf8");
    assert.match(source, /banners\(/, name);
    assert.doesNotMatch(source, /oneBanner\(/, name);
  }
});

test("the issues screen keeps spacing in the scale, one banner and a page of rows", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../web/views/issues.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /style: "[^"]*\d+px/);
  assert.match(source, /banners\(\)/);
  assert.doesNotMatch(source, /oneBanner\(/);
  assert.match(source, /const PAGE = 25/);
});

test("the schedules screen keeps spacing in the scale, has no disabled buttons and shows cron errors inline", async () => {
  const { readFile } = await import("node:fs/promises");
  for (const name of ["schedules", "schedule-form"]) {
    const source = await readFile(new URL(`../web/views/${name}.js`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /style: "/, name);
    assert.doesNotMatch(source, /disabled:/, name);
    assert.doesNotMatch(source, /class: "small primary"/, name);
  }
  const form = await readFile(new URL("../web/views/schedule-form.js", import.meta.url), "utf8");
  assert.match(form, /fieldError\(field, error\.message\)/);
});

test("skills, settings and help keep spacing in the scale; help's FAQ is a six-entry accordion", async () => {
  const { readFile } = await import("node:fs/promises");
  for (const name of ["skills", "settings", "help", "help-content"]) {
    const source = await readFile(new URL(`../web/views/${name}.js`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /style: "/, name);
  }
  const help = await readFile(new URL("../web/views/help-content.js", import.meta.url), "utf8");
  assert.equal(help.match(/^\s+entry\("/gm).length, 6);
  const settings = await readFile(new URL("../web/views/parts.js", import.meta.url), "utf8");
  assert.match(settings, /fieldError\(field, error\.message\)/);
});

test("the runs screen keeps spacing in the scale and shows an unreadable output inline", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../web/views/runs.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /style: "[^"]*\d+px/);
  assert.match(source, /Output could not be read/);
});

test("run-view prompt, stdout and stderr grow with the page; other .out blocks stay capped", async () => {
  const { readFile } = await import("node:fs/promises");
  const css = await readFile(new URL("../web/styles.css", import.meta.url), "utf8");
  const runs = await readFile(new URL("../web/views/runs.js", import.meta.url), "utf8");
  const issue = await readFile(new URL("../web/views/issue.js", import.meta.url), "utf8");
  const flows = await readFile(new URL("../web/views/flows.js", import.meta.url), "utf8");
  const skills = await readFile(new URL("../web/views/skills.js", import.meta.url), "utf8");
  assert.match(css, /\.out \{[^}]*max-height: 420px/);
  assert.match(css, /\.out\.fit \{[^}]*max-height: none;[^}]*overflow: visible/);
  assert.equal((runs.match(/class: "out fit"/g) ?? []).length, 3);
  assert.doesNotMatch(runs, /\bsticky\b/);
  const dom = await readFile(new URL("../web/lib/dom.js", import.meta.url), "utf8");
  // Failures are capped .out blocks, through failureText.
  assert.match(dom, /h\("pre", \{ class: "out" \}/);
  assert.match(issue, /failureText\(issue\.error\)/);
  assert.match(flows, /failureText\(flow\.save\.error\)/);
  assert.match(skills, /class: "out flush"/);
});

test("the flows screens keep spacing in the scale and show save errors inline", async () => {
  const { readFile } = await import("node:fs/promises");
  const flows = await readFile(new URL("../web/views/flows.js", import.meta.url), "utf8");
  const editor = await readFile(new URL("../web/views/editor.js", import.meta.url), "utf8");
  for (const source of [flows, editor]) assert.doesNotMatch(source, /style: "[^"]*\d+px/);
  assert.doesNotMatch(flows, /toast\([^)]*true\)/);
  assert.match(flows, /flow\.saveError = error\.message/);
  assert.equal((flows.match(/class: "primary"/g) ?? []).length, 1);
});

test("the drift banner keeps Keep mine as primary and puts shipped files under Compare", async () => {
  const { readFile } = await import("node:fs/promises");
  const flows = await readFile(new URL("../web/views/flows.js", import.meta.url), "utf8");
  const start = flows.indexOf("listing.drift.length");
  const end = flows.indexOf("promptForm", start);
  const drift = flows.slice(start, end);
  assert.match(drift, /class: "small primary"[^]*Keep mine/s);
  assert.match(drift, /h\("details", \{ class: "menu" \}, h\("summary", \{\}, "Compare"\)/);
  assert.ok(drift.indexOf("Keep mine") < drift.indexOf('"Compare"'));
  assert.match(drift, /Compare[\s\S]*listing\.drift\.map/);
});
