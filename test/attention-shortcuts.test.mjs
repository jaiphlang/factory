// Retry on Needs attention is mouse-only. Drawn by the real issue view on a
// small fake DOM (there is no browser in the test suite) with the API stubbed.

import assert from "node:assert/strict";
import { test } from "node:test";
import { matchKey } from "../web/lib/shortcuts.js";

class FakeNode {}
class Text extends FakeNode {
  constructor(text) { super(); this.text = text; this.parent = null; }
  get textContent() { return this.text; }
}
class Element extends FakeNode {
  constructor(tag) {
    super();
    this.tag = tag; this.children = []; this.attrs = {}; this.listeners = {}; this.parent = null; this.value = ""; this.className = ""; this.hidden = false; this.disabled = false;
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
  removeAttribute(key) { delete this.attrs[key]; }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  dispatchEvent(event) {
    for (const fn of this.listeners[event.type] ?? []) fn(event);
    this.parent?.dispatchEvent?.(event);
  }
  click() { this.dispatchEvent({ type: "click" }); }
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
globalThis.document = { createElement: (tag) => new Element(tag), createTextNode: (text) => new Text(text), getElementById: (id) => slots[id] ?? null, activeElement: null };
globalThis.window = { scrollY: 0, scrollTo() {} };
globalThis.location = { hash: "#/issue/I-1" };
globalThis.localStorage = { getItem: () => "0", setItem() {} };

const issue = {
  id: "I-1", title: "Add a thing", state: "attention", risk: 5, error: "the build failed", failed_from: "ready",
  plan: "Do the thing.", question: "Which API?", patch: { check: "passed" },
  review: { recommendation: "merge", summary: "Looks fine." },
  type: "change", kind: "feature", tier: "deep", effort: "high", source: "human",
  created_at: "2026-01-01T00:00:00Z", history: [], thread: [], runs: [], body: "Please.", related: { blocks: [] },
};
const needsYou = [];
globalThis.fetch = async (url) => {
  const body = url === "/api/issues/I-1" ? issue
    : url === "/api/status" ? { needs_you: needsYou, setup: [], usage: { state: "ok" }, budget: {}, clone: {}, paused: false, policy: {} }
    : {};
  return { ok: true, status: 200, text: async () => JSON.stringify(body) };
};

const { issueView } = await import("../web/views/issue.js");
const { hooks, view } = await import("../web/lib/state.js");
const { forgetSignature } = await import("../web/lib/state.js");
const { buildCommands } = await import("../web/views/commands.js");

const tick = () => new Promise((done) => setTimeout(done, 5));
const load = async (state = "attention") => {
  issue.state = state;
  forgetSignature();
  view.replaceChildren();
  await issueView("I-1");
  await tick();
};
const button = (name) => view.querySelector(`[data-cmd="${name}"]`);
const labeled = (name) => view.all().find((node) => node.tag === "button" && node.textContent.startsWith(name));
const enter = (target, extra = {}) => ({ key: "Enter", target: { tagName: target }, ...extra });

test("Retry has no shortcut chip, tooltip, or Cmd/Ctrl+Enter, including from the comment box", async () => {
  await load();
  const retry = button("retry");
  assert.equal(retry.textContent, "Retry");
  assert.equal("data-primary" in retry.attrs, false);
  assert.equal(retry.attrs.title, undefined);
  assert.equal(retry.attrs["aria-keyshortcuts"], undefined);
  assert.equal(retry.all().some((node) => node.tag === "kbd"), false);
  const fresh = labeled("Retry on clean base");
  assert.equal(fresh.attrs.title, undefined);
  assert.equal(fresh.all().some((node) => node.tag === "kbd"), false);
  const note = labeled("Add note");
  assert.equal("data-primary" in note.attrs, false);

  const commands = buildCommands();
  assert.equal(commands.find((command) => command.id === "issue-retry"), undefined);
  assert.equal(commands.find((command) => command.id === "primary").when(), false);
  for (const extra of [{ ctrlKey: true }, { metaKey: true }]) {
    assert.equal(matchKey(commands, enter("TEXTAREA", extra)).command, null);
    assert.equal(matchKey(commands, enter("BODY", extra)).command, null);
  }
  const chord = matchKey(commands, { key: "t", target: { tagName: "BODY" } }, matchKey(commands, { key: "a", target: { tagName: "BODY" } }, { pending: null }, 0).state, 10);
  assert.equal(chord.command, null);
  assert.equal(commands.find((command) => command.id === "issue-reject").when(), true);
});

test("the remaining primaries still match Cmd/Ctrl+Enter from their text fields", async () => {
  const cases = [
    ["needs_info", "answer"],
    ["plan_review", "approve"],
    ["review", "approve"],
  ];
  for (const [state, cmd] of cases) {
    await load(state);
    assert.ok("data-primary" in button(cmd).attrs, state);
    const commands = buildCommands();
    assert.equal(commands.find((command) => command.id === "primary").when(), true, state);
    assert.equal(matchKey(commands, enter("TEXTAREA", { ctrlKey: true })).command.id, "primary", state);
    assert.equal(matchKey(commands, enter("BODY", { metaKey: true })).command.id, "primary", state);
  }
});

test("the pager's Previous and Next show their shortcuts and still link to the neighbours", async () => {
  needsYou.push({ id: "I-0" }, { id: "I-1" }, { id: "I-2" });
  hooks.commands = buildCommands();
  await load("plan_review");
  needsYou.length = 0;
  const links = view.all().filter((node) => node.tag === "a" && node.classList.contains("small") && /^(Previous|Next)/.test(node.textContent));
  assert.equal(links.length, 2);
  for (const [link, id, label, command] of [[links[0], "I-0", "Previous", "prev-issue"], [links[1], "I-2", "Next", "next-issue"]]) {
    assert.equal(link.attrs.href, `#/issue/${id}`);
    assert.ok(link.attrs["aria-keyshortcuts"], `${label} has aria-keyshortcuts`);
    assert.ok(link.all().some((node) => node.tag === "kbd"), `${label} shows a chip`);
    assert.ok(buildCommands().some((entry) => entry.id === command));
  }
});

test("a missing issue is a heading, one sentence, and Go back to Issues", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (url === "/api/issues/I-gone") return { ok: false, status: 404, text: async () => JSON.stringify({ error: "no such issue: I-gone" }) };
    return real(url);
  };
  forgetSignature();
  view.replaceChildren();
  await issueView("I-gone");
  globalThis.fetch = real;
  assert.equal(view.querySelector("h1").textContent, "Issue not found");
  assert.match(view.textContent, /No issue I-gone\./);
  const back = view.all().find((node) => node.tag === "a" && node.textContent === "Go back to Issues");
  assert.equal(back.attrs.href, "#/issues");
  assert.ok(back.classList.contains("primary"));
});
