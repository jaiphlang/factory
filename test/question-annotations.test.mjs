// Comments on the agent's question, drawn by the real issue view on a small fake DOM
// with the API stubbed: they go out with the answer, with and without a form.

import assert from "node:assert/strict";
import { test, mock } from "node:test";

// Removing a comment counts down on an interval; the test lets it finish at once.
mock.timers.enable({ apis: ["setInterval"] });

class FakeNode {}
class Text extends FakeNode {
  nodeType = 3;
  constructor(text) { super(); this.text = text; this.parent = null; }
  get textContent() { return this.text; }
  get parentNode() { return this.parent; }
  splitText(offset) {
    const next = new Text(this.text.slice(offset));
    this.text = this.text.slice(0, offset);
    const list = this.parent.children;
    list.splice(list.indexOf(this) + 1, 0, next);
    next.parent = this.parent;
    return next;
  }
}
class Element extends FakeNode {
  nodeType = 1;
  constructor(tag) {
    super();
    this.tag = tag; this.children = []; this.attrs = {}; this.listeners = {}; this.parent = null; this.value = ""; this.className = ""; this.hidden = false; this.disabled = false; this.checked = false;
  }
  get tagName() { return String(this.tag).toUpperCase(); }
  get parentNode() { return this.parent; }
  get childNodes() { return this.children; }
  get classList() { return { contains: (name) => this.className.split(/\s+/).includes(name), add() {}, remove() {} }; }
  get dataset() { return { keep: this.attrs["data-keep"] }; }
  get id() { return this.attrs.id ?? ""; }
  get textContent() { return this.children.map((child) => child.textContent).join(""); }
  getAttribute(key) { return key in this.attrs ? this.attrs[key] : null; }
  setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; }
  set textContent(text) { this.children = []; this.append(new Text(text)); }
  get nextElementSibling() {
    const list = this.parent?.children.filter((child) => child instanceof Element) ?? [];
    return list[list.indexOf(this) + 1] ?? null;
  }
  append(...nodes) { for (const node of nodes) { node.parent = this; this.children.push(node); } }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  insertBefore(node, before) {
    if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1);
    node.parent = this;
    const at = before ? this.children.indexOf(before) : this.children.length;
    if (at < 0) this.children.push(node);
    else this.children.splice(at, 0, node);
    return node;
  }
  appendChild(node) { return this.insertBefore(node, null); }
  focus() { document.activeElement = this; }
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
const selection = {
  range: null,
  get isCollapsed() { return this.range == null; },
  get rangeCount() { return this.range ? 1 : 0; },
  getRangeAt(index) {
    if (index !== 0 || !this.range) throw new Error("no range");
    return this.range;
  },
  removeAllRanges() { this.range = null; },
};
const listeners = {};
globalThis.Node = FakeNode;
globalThis.document = {
  createElement: (tag) => new Element(tag),
  createTextNode: (text) => new Text(text),
  getElementById: (id) => slots[id] ?? null,
  activeElement: null,
  getSelection: () => selection,
  addEventListener: (type, fn) => { (listeners[type] ??= []).push(fn); },
  removeEventListener: (type, fn) => { listeners[type] = (listeners[type] ?? []).filter((item) => item !== fn); },
  dispatchEvent: (event) => { for (const fn of [...(listeners[event.type] ?? [])]) fn(event); },
};
globalThis.window = { scrollY: 0, scrollTo() {} };
globalThis.location = { hash: "#/issue/I-1" };

const FORM = [{ id: "module", label: "Module", type: "radio", options: ["server", "web"], required: true, default: "" }];
const issue = {
  id: "I-1", title: "Pick a module", state: "needs_info", question: "My guesses:\n\n- it lives in the server\n- it needs a test", form: null,
  safety: 6, type: "change", kind: "feature", source: "human",
  created_at: "2026-01-01T00:00:00Z", history: [], thread: [], runs: [], body: "Please.", related: { blocks: [] },
};
const posts = [];
globalThis.fetch = async (url, init = {}) => {
  if (init.method === "POST") posts.push(JSON.parse(init.body));
  const body = url === "/api/issues/I-1" ? issue
    : url === "/api/status" ? { needs_you: [], setup: [], usage: { state: "ok" }, budget: {}, clone: {}, paused: false, policy: {} }
    : {};
  return { ok: true, status: 200, text: async () => JSON.stringify(body) };
};

const { issueView } = await import("../web/views/issue.js");
const { view, forgetSignature } = await import("../web/lib/state.js");

const tick = () => new Promise((done) => setTimeout(done, 5));
const load = async (form) => {
  issue.form = form;
  posts.length = 0;
  forgetSignature();
  view.replaceChildren();
  await issueView("I-1");
  await tick();
};
const type = (node, text) => { node.value = text; node.dispatchEvent({ type: "input" }); };
const anno = (suffix) => view.all().find((node) => node.attrs?.["data-anno"]?.endsWith(suffix));
function textNodesOf(node, out = []) {
  if (node instanceof Text) out.push(node);
  else for (const child of node.children ?? []) textNodesOf(child, out);
  return out;
}
function place(nodes, index) {
  let pos = 0;
  for (let i = 0; i < nodes.length; i += 1) {
    const len = nodes[i].text.length;
    if (index < pos + len || i === nodes.length - 1) return { node: nodes[i], offset: index - pos };
    pos += len;
  }
  return null;
}
function pick(phrase) {
  for (const body of view.all().filter((node) => node.className.split(/\s+/).includes("anno-body"))) {
    const nodes = textNodesOf(body);
    const at = nodes.map((node) => node.text).join("").indexOf(phrase);
    if (at < 0) continue;
    const start = place(nodes, at);
    const end = place(nodes, at + phrase.length);
    selection.range = { startContainer: start.node, startOffset: start.offset, endContainer: end.node, endOffset: end.offset };
    document.dispatchEvent({ type: "mouseup", target: view });
    return;
  }
  assert.fail(`phrase not in the question: ${phrase}`);
}
const comment = (phrase, text) => {
  pick(phrase);
  type(anno("-input"), text);
  anno("-input").dispatchEvent({ type: "blur" });
};
const send = async () => {
  view.querySelector('[data-cmd="answer"]').click();
  await tick();
};

test("a comment on the question goes out with the typed answer", async () => {
  await load(null);
  comment("in the server", "no, in the web app");
  view.querySelector("#note-answer").value = "Thanks.";
  await send();
  assert.deepEqual(posts, [{ action: "answer", text: '- Comment on "in the server": no, in the web app\n\nOther feedback:\nThanks.' }]);
});

test("a comment alone is an answer, and the draft is forgotten after sending", async () => {
  await load(null);
  comment("needs a test", "yes");
  await send();
  assert.deepEqual(posts.map((post) => post.text), ['- Comment on "needs a test": yes']);
  await load(null);
  assert.equal(anno("-text"), undefined);
});

test("with a form, the comments and the form answer both go out", async () => {
  await load(FORM);
  const server = view.querySelectorAll("input").find((input) => input.attrs.type === "radio");
  comment("in the server", "wrong module");
  server.checked = true;
  server.dispatchEvent({ type: "change" });
  await send();
  assert.deepEqual(posts, [{ action: "answer", text: '- Module: server\n\n- Comment on "in the server": wrong module' }]);
});

test("with a form, a comment alone enables sending", async () => {
  await load(FORM);
  comment("in the server", "wrong module");
  await send();
  assert.equal(posts.length, 1);
  assert.match(posts[0].text, /^- Module: \(no answer\)\n\n- Comment on "in the server": wrong module$/);
});

test("without comments the card sends the typed answer as before", async () => {
  await load(null);
  view.querySelector("#note-answer").value = "The parser.";
  await send();
  assert.deepEqual(posts, [{ action: "answer", text: "The parser." }]);
});

const { matchKey } = await import("../web/lib/shortcuts.js");
const { buildCommands } = await import("../web/views/commands.js");
const shown = (name) => {
  const node = view.querySelector(`[data-cmd="${name}"]`);
  return node && !node.hidden;
};
// Press the two keys of a chord through the shortcut layer, as the page does.
const chord = (...keys) => {
  let state = { pending: null };
  for (const key of keys) {
    const event = { type: "keydown", key, target: view, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false, preventDefault() {} };
    const result = matchKey(buildCommands(), event, state);
    state = result.state;
    result.command?.run();
  }
};

test("an empty answer shows Approve, and a:a sends the confirmation", async () => {
  for (const form of [null, FORM]) {
    await load(form);
    assert.equal(shown("approve"), true);
    assert.equal(shown("answer"), false);
    assert.match(view.querySelector('[data-cmd="approve"]').className, /btn-approve/);
    chord("a", "a");
    await tick();
    assert.deepEqual(posts, [{ action: "answer", text: "Approved: your guesses are right" }]);
  }
});

test("typing or commenting swaps Approve for Send answer, clearing swaps back", async () => {
  await load(null);
  const field = view.querySelector("#note-answer");
  type(field, "No.");
  assert.deepEqual([shown("approve"), shown("answer")], [false, true]);
  chord("a", "a");
  await tick();
  assert.equal(posts.length, 0);
  chord("a", "s");
  await tick();
  assert.deepEqual(posts.map((post) => post.text), ["No."]);
  await load(null);
  type(view.querySelector("#note-answer"), "");
  comment("in the server", "wrong");
  assert.deepEqual([shown("approve"), shown("answer")], [false, true]);
  anno("-delete").click();
  mock.timers.tick(5000);
  assert.deepEqual([shown("approve"), shown("answer")], [true, false]);
});

test("picking a form option swaps Approve for Send answer, and a default counts", async () => {
  await load(FORM);
  const server = view.querySelectorAll("input").find((input) => input.attrs.type === "radio");
  server.checked = true;
  server.dispatchEvent({ type: "change" });
  assert.deepEqual([shown("approve"), shown("answer")], [false, true]);
  chord("a", "a");
  await tick();
  assert.equal(posts.length, 0);
  chord("a", "s");
  await tick();
  assert.deepEqual(posts.map((post) => post.text), ["- Module: server"]);
  await load([{ ...FORM[0], default: "web" }]);
  assert.deepEqual([shown("approve"), shown("answer")], [false, true]);
});
