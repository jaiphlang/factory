// The plan approval card, drawn by the real issue view on a small fake DOM
// (there is no browser in the test suite) with the API stubbed.

import assert from "node:assert/strict";
import { test, mock } from "node:test";

// Delete starts a 5 s countdown (anno-delete.js). These tests are about what
// a finished delete leaves, so the countdown runs on mocked timers and
// deleteNow lets it finish at once.
mock.timers.enable({ apis: ["setInterval"] });
const deleteNow = () => {
  anno("-delete").click();
  mock.timers.tick(5000);
};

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
globalThis.localStorage = { getItem: () => "0", setItem() {} };

const PLAN = "### Approach\n\n- change `foo.js`\n- add a test\n\n```\nnpm test\n```";
const issue = {
  id: "I-1", title: "Add a thing", state: "plan_review", safety: 6, plan: PLAN, type: "change",
  kind: "feature", tier: "deep", effort: "high", source: "human",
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
const { hooks, view } = await import("../web/lib/state.js");
const { forgetSignature } = await import("../web/lib/state.js");
const { matchKey } = await import("../web/lib/shortcuts.js");
const { buildCommands } = await import("../web/views/commands.js");

const tick = () => new Promise((done) => setTimeout(done, 5));
const draw = async () => { forgetSignature(); await issueView("I-1"); await tick(); };
// Chord state for the same shortcut listener the page installs on window.
let chord = { pending: null };
// A page load: nothing typed earlier is on screen.
const load = async () => { chord = { pending: null }; view.replaceChildren(); await draw(); };
const type = (node, text) => { node.value = text; node.dispatchEvent({ type: "input" }); };
const button = (name) => view.querySelector(`[data-cmd="${name}"]`);
const card = () => view.querySelector("section");
const text = (label) => view.all().find((node) => node.tag === "button" && node.textContent.startsWith(label));
const named = (name) => view.all().find((node) => node.tag === "label" && node.textContent.includes(name));
const chips = (node) => node.children.filter((child) => child.tag === "span" && child.className.includes("chip")).map((child) => child.textContent);

test("the plan is rendered markdown on a card without noise", async () => {
  await load();
  const decision = view.all().find((node) => node.className.includes("decision"));
  assert.ok(decision.all().some((node) => node.tag === "h4" && node.textContent === "Approach"));
  assert.equal(decision.all().filter((node) => node.tag === "li").length, 2);
  assert.ok(decision.all().some((node) => node.tag === "code" && node.textContent === "foo.js"));
  assert.ok(!decision.textContent.includes("###"));
  assert.ok(!decision.textContent.includes("Triage rated this"));
  assert.ok(!decision.textContent.includes("Plan approval"));
  assert.ok(!decision.all().some((node) => node.tag === "label" && node.textContent === "Plan"));
  assert.ok(decision.querySelector("#plan-edit").hidden);
});

test("Edit plan shows the raw text, and Approve sends the edit", async () => {
  await load();
  posts.length = 0;
  text("Edit plan").click();
  const editor = view.querySelector("#plan-edit");
  assert.equal(editor.hidden, false);
  assert.equal(editor.value, PLAN);
  type(editor, "### New\n\n- only this");
  const toggle = text("Done");
  toggle.click();
  assert.ok(view.all().some((node) => node.tag === "h4" && node.textContent === "New"));
  button("approve").click();
  await tick();
  assert.equal(posts[0].action, "approve_plan");
  assert.equal(posts[0].plan, "### New\n\n- only this");
});

test("Approve sends the original plan when untouched", async () => {
  await load();
  posts.length = 0;
  button("approve").click();
  await tick();
  assert.equal(posts[0].plan, PLAN);
});

test("Open next sits on the same row as the buttons", async () => {
  await load();
  const row = button("reject").parent;
  assert.equal(named("Open next issue that needs me").parent, row);
  assert.ok(row.className.includes("actions"));
});

test("plan-approval meta chips drop the state and label safety, type, agent, and author", async () => {
  await load();
  const meta = view.all().find((node) => node.className.includes("meta"));
  assert.deepEqual(chips(meta), ["Safety: 6", "Type: feature", "Agent: deep · high", "Created by: human"]);
  assert.ok(!meta.textContent.includes("Needs your approval"));
});

test("typing feedback swaps Approve for Send feedback", async () => {
  await load();
  posts.length = 0;
  const field = view.querySelector("#note-revise");
  assert.equal(button("approve").hidden, false);
  assert.equal(button("send-back").hidden, true);
  type(field, "  ");
  assert.equal(button("approve").hidden, false);
  type(field, "use a queue");
  assert.equal(button("approve").hidden, true);
  assert.equal(button("send-back").hidden, false);
  assert.equal(button("send-back").textContent, "Send feedback");
  assert.ok(button("send-back").className.includes("btn-plan"));
  hooks.commands = [];
  button("send-back").click();
  await tick();
  assert.deepEqual(posts[0], { action: "revise_plan", text: "use a queue" });
  type(field, "");
  assert.equal(button("approve").hidden, false);
  assert.equal(button("send-back").hidden, true);
});

test("a redraw keeps the typed feedback and the button swap", async () => {
  await load();
  type(view.querySelector("#note-revise"), "later");
  await draw();
  assert.equal(view.querySelector("#note-revise").value, "later");
  assert.equal(button("approve").hidden, true);
  assert.equal(button("send-back").hidden, false);
});

test("the approve shortcut does nothing while Approve is hidden", async () => {
  await load();
  const { buildCommands } = await import("../web/views/commands.js");
  const approve = buildCommands().find((command) => command.id === "issue-approve");
  assert.equal(approve.when(), true);
  const field = view.querySelector("#note-revise");
  type(field, "needs work");
  assert.equal(approve.when(), false);
  type(field, "");
  assert.equal(approve.when(), true);
});

test("the Approve plan button is approve green", async () => {
  await load();
  assert.ok(button("approve").classList.contains("btn-approve"));
});

test("the history note is indented with the feed and warns that triage may advance it", async () => {
  await load();
  const compose = view.all().find((node) => node.className.split(/\s+/).includes("feed-compose"));
  assert.ok(compose, "the note sits in the feed content column");
  const hint = compose.all().find((node) => node.className.split(/\s+/).includes("hint") && node.textContent.includes("triage"));
  assert.match(hint.textContent, /back to triage/);
  assert.match(hint.textContent, /plan approval/);
  assert.match(hint.textContent, /Drop or paste images/);
  assert.ok(compose.querySelector("#note-comment"));
  assert.ok(compose.all().some((node) => node.tag === "button" && node.textContent === "Add note"));
});

// Select a rendered phrase, release the mouse, then press keys the way a reviewer would.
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
function select(phrase) {
  const bodies = view.all().filter((node) => node.className.split(/\s+/).includes("anno-body"));
  for (const body of bodies) {
    const nodes = textNodesOf(body);
    const full = nodes.map((node) => node.text).join("");
    const at = full.indexOf(phrase);
    if (at < 0) continue;
    const start = place(nodes, at);
    const end = place(nodes, at + phrase.length);
    selection.range = { startContainer: start.node, startOffset: start.offset, endContainer: end.node, endOffset: end.offset };
    return;
  }
  assert.fail(`phrase not in the plan: ${phrase}`);
}
// `target` is the focused node, the way a keydown actually fires. The plan
// listener runs first; unless it stops the event, the shortcut layer runs
// next, and an uncancelled Backspace leaves the page.
function press(key, target = view) {
  const event = {
    type: "keydown", key, target, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false,
    defaultPrevented: false, stopped: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() { this.stopped = true; },
  };
  document.dispatchEvent(event);
  if (!event.stopped) {
    const result = matchKey(buildCommands(), event, chord);
    chord = result.state;
    if (result.handled) event.preventDefault();
    result.command?.run();
  }
  if (key === "Backspace" && !event.defaultPrevented) location.hash = "#/away";
  return event;
}
// The end of a selection: the browser fires mouseup on the element under the pointer.
function release(target = view) {
  document.dispatchEvent({ type: "mouseup", target });
}
// Select a phrase and release, as a reviewer drags across it.
function pick(phrase, target = view) {
  select(phrase);
  release(target);
}
const blur = (node) => node.dispatchEvent({ type: "blur" });
const anno = (suffix) => view.all().find((node) => node.attrs?.["data-anno"]?.endsWith(suffix));
const marks = () => view.all().filter((node) => node.tag === "mark");
const namedButtons = (label) => view.all().filter((node) => node.tag === "button" && node.textContent === label);

test("selecting a phrase opens a focused comment field, with no Save, Remove or Restore", async () => {
  await load();
  const rows = view.all().filter((node) => node.className.split(" ").includes("anno-block"));
  assert.equal(rows.length, 4);
  assert.deepEqual(rows.map((row) => row.attrs["data-kind"]), ["heading", "item", "item", "code"]);
  assert.equal(anno("-input"), undefined);
  assert.equal(button("approve").hidden, false);
  pick("change foo.js");
  const input = anno("-input");
  assert.equal(input.value, "");
  assert.equal(document.activeElement, input);
  assert.equal(marks().map((node) => node.textContent).join(""), "change foo.js");
  assert.ok(marks().every((node) => node.className.includes("comment")));
  for (const label of ["Save", "Remove", "Restore", "Comment"]) assert.equal(namedButtons(label).length, 0);
  assert.equal(anno("-save"), undefined);
  // Typing in the field must not start a second note on whatever is selected.
  select("add a test");
  release(input);
  assert.equal(anno("-input"), input);
  assert.equal(marks().some((node) => node.textContent === "add a test"), false);
  blur(input);
  assert.equal(anno("-input"), undefined);
  assert.equal(marks().length, 0);
});

test("a typed comment is kept when the field loses focus and goes out with the free text", async () => {
  await load();
  posts.length = 0;
  pick("change foo.js");
  type(anno("-input"), " use bar.js ");
  assert.equal(button("approve").hidden, true);
  assert.equal(button("send-back").hidden, false);
  blur(anno("-input"));
  assert.equal(anno("-input"), undefined);
  assert.ok(view.all().some((node) => node.tag === "p" && node.textContent === "use bar.js"));
  type(view.querySelector("#note-revise"), "also the docs");
  button("send-back").click();
  await tick();
  assert.deepEqual(posts[0], {
    action: "revise_plan",
    text: "- Comment on \"change foo.js\": use bar.js\n\nOther feedback:\nalso the docs",
  });
  await load();
  assert.equal(button("approve").hidden, false);
  assert.equal(marks().length, 0);
});

test("a comment still open is sent, and Escape trims it and keeps it", async () => {
  await load();
  posts.length = 0;
  pick("Approach");
  const input = anno("-input");
  type(input, " rename ");
  input.dispatchEvent({ type: "keydown", key: "Escape" });
  assert.equal(anno("-input"), undefined);
  assert.equal(anno("-text").textContent, "rename");
  assert.equal(document.activeElement, anno("-mark"));
  anno("-text").click();
  assert.equal(anno("-input").value, "rename");
  type(anno("-input"), "rename it");
  button("send-back").click();
  await tick();
  assert.equal(posts[0].text, '- Comment on "Approach": rename it');
});

test("an empty note is dropped on blur and on Escape", async () => {
  await load();
  pick("Approach");
  blur(anno("-input"));
  assert.equal(marks().length, 0);
  assert.equal(button("approve").hidden, false);
  pick("Approach");
  type(anno("-input"), "   ");
  anno("-input").dispatchEvent({ type: "keydown", key: "Escape" });
  assert.equal(marks().length, 0);
  assert.equal(anno("-input"), undefined);
  assert.equal(button("approve").hidden, false);
});

test("selecting another phrase closes the open note, and drops it when empty", async () => {
  await load();
  pick("Approach");
  pick("foo.js");
  assert.equal(marks().map((node) => node.textContent).join(""), "foo.js");
  type(anno("-input"), "b");
  pick("Approach");
  assert.equal(marks().map((node) => node.textContent).sort().join(","), "Approach,foo.js");
  assert.ok(view.all().some((node) => node.tag === "p" && node.textContent === "b"));
  blur(anno("-input"));
  assert.equal(marks().map((node) => node.textContent).join(""), "foo.js");
  assert.equal(button("approve").hidden, true);
  deleteNow();
  assert.equal(button("approve").hidden, false);
});

test("Delete removes a comment, and Backspace or Delete never strike plan text", async () => {
  await load();
  pick("Approach");
  type(anno("-input"), "rename");
  blur(anno("-input"));
  anno("-mark").click();
  assert.equal(anno("-input").value, "rename");
  blur(anno("-input"));
  deleteNow();
  assert.equal(button("approve").hidden, false);
  select("npm test");
  const back = press("Backspace");
  const del = press("Delete");
  assert.equal(back.defaultPrevented, true);
  assert.equal(del.defaultPrevented, true);
  assert.equal(marks().length, 0);
  assert.equal(anno("-restore"), undefined);
  assert.equal(button("approve").hidden, false);
  assert.equal(location.hash, "#/issue/I-1");
});

test("a redraw keeps the notes and the button swap", async () => {
  await load();
  pick("add a test");
  type(anno("-input"), "why");
  blur(anno("-input"));
  await draw();
  assert.ok(marks().some((node) => node.textContent === "add a test" && node.className.includes("comment")));
  assert.equal(button("approve").hidden, true);
  deleteNow();
  assert.equal(button("approve").hidden, false);
});

test("a note on a block the plan edit changed is dropped", async () => {
  await load();
  pick("foo.js");
  type(anno("-input"), "x");
  blur(anno("-input"));
  text("Edit plan").click();
  type(view.querySelector("#plan-edit"), PLAN.replace("change", "rewrite"));
  text("Done").click();
  assert.equal(marks().length, 0);
  assert.equal(button("approve").hidden, false);
  text("Edit plan").click();
  type(view.querySelector("#plan-edit"), PLAN);
  text("Done").click();
  assert.ok(marks().some((node) => node.textContent === "foo.js"));
  deleteNow();
});

test("comment fields do not share a data-keep key", async () => {
  await load();
  pick("Approach");
  assert.equal(anno("-input").attrs["data-keep"], undefined);
  type(anno("-input"), "first");
  pick("foo.js");
  assert.equal(anno("-input").attrs["data-keep"], undefined);
  type(anno("-input"), "b");
  blur(anno("-input"));
  deleteNow();
  deleteNow();
});

test("a poll with an edited plan keeps an open comment", async () => {
  await load();
  text("Edit plan").click();
  type(view.querySelector("#plan-edit"), `${PLAN}\n\nExtra.`);
  text("Done").click();
  pick("Approach");
  type(anno("-input"), "keep me");
  await draw();
  assert.equal(anno("-input").value, "keep me");
  assert.equal(button("approve").hidden, true);
  blur(anno("-input"));
  deleteNow();
  text("Edit plan").click();
  type(view.querySelector("#plan-edit"), PLAN);
  text("Done").click();
});

test("selecting the same phrase reopens its note, and an overlapping phrase is ignored", async () => {
  await load();
  pick("change foo.js");
  type(anno("-input"), "a");
  blur(anno("-input"));
  pick("change foo.js");
  assert.equal(anno("-input").value, "a");
  type(anno("-input"), "ab");
  blur(anno("-input"));
  pick("foo");
  assert.equal(anno("-input"), undefined);
  assert.ok(view.all().some((node) => node.tag === "p" && node.textContent === "ab"));
  assert.equal(marks().some((node) => node.textContent === "foo"), false);
  deleteNow();
});

test("a repeated word opens a note only in the block that was selected", async () => {
  await load();
  pick("test");
  const open = marks();
  assert.equal(open.length, 1);
  assert.equal(open[0].textContent, "test");
  assert.equal(open[0].parent.tag, "li");
  blur(anno("-input"));
});

test("Reject sends the comments and clears them", async () => {
  await load();
  posts.length = 0;
  pick("foo.js");
  type(anno("-input"), "no");
  button("reject").click();
  await tick();
  assert.equal(posts[0].action, "reject");
  assert.equal(posts[0].text, '- Comment on "foo.js": no');
  await load();
  assert.equal(marks().length, 0);
  assert.equal(button("approve").hidden, false);
});

test("an overlapping phrase does not reject, send the plan back, or leave the page", async () => {
  await load();
  posts.length = 0;
  pick("change foo.js");
  type(anno("-input"), "u");
  blur(anno("-input"));
  assert.equal(button("send-back").hidden, false);
  const mark = marks().find((node) => node.textContent.includes("foo"));
  select("foo");
  release(mark);
  assert.equal(anno("-input"), undefined);
  // "ar" is the Reject chord, while Send feedback is up.
  const started = press("a", mark);
  const rejected = press("r", mark);
  assert.equal(started.stopped, true);
  assert.equal(rejected.stopped, true);
  assert.equal(posts.length, 0);
  const back = press("Backspace", mark);
  assert.equal(back.defaultPrevented, true);
  assert.equal(location.hash, "#/issue/I-1");
  assert.equal(marks().some((node) => node.textContent === "foo"), false);
  deleteNow();
});

test("selecting an issue id comments on that link", async () => {
  issue.plan = `${PLAN}\n\nSee I-0042.`;
  try {
    await load();
    posts.length = 0;
    const link = view.all().find((node) => node.tag === "a" && node.textContent === "I-0042");
    assert.ok(link, "the issue id is a link");
    pick("I-0042", link);
    assert.equal(document.activeElement, anno("-input"));
    assert.ok(marks().some((node) => node.textContent === "I-0042"));
    type(anno("-input"), "a");
    assert.equal(button("approve").hidden, true);
    blur(anno("-input"));
    select("I-0042");
    const back = press("Backspace", view.all().find((node) => node.tag === "a" && node.textContent === "I-0042"));
    assert.equal(back.defaultPrevented, true);
    assert.equal(location.hash, "#/issue/I-1");
    deleteNow();
  } finally {
    issue.plan = PLAN;
    location.hash = "#/issue/I-1";
    await load();
  }
});

test("a link outside the plan still rejects with a then r", async () => {
  await load();
  posts.length = 0;
  const link = document.createElement("a");
  link.append(document.createTextNode("Elsewhere"));
  view.append(link);
  select("Approach");
  const typed = press("a", link);
  assert.equal(typed.stopped, false);
  assert.equal(anno("-input"), undefined);
  press("r", link);
  await tick();
  assert.equal(posts[0]?.action, "reject");
  location.hash = "#/issue/I-1";
  await load();
});

test("a selection stored on the element still opens a note on that phrase", async () => {
  await load();
  const body = view.all().find((node) => node.className.split(/\s+/).includes("anno-body") && node.textContent.includes("Approach"));
  const heading = body.all().find((node) => node.tag === "h4");
  selection.range = { startContainer: heading, startOffset: 0, endContainer: heading, endOffset: heading.childNodes.length };
  release();
  assert.equal(marks().map((node) => node.textContent).join(""), "Approach");
  assert.equal(document.activeElement, anno("-input"));
  blur(anno("-input"));
});

test("a keyboard selection (Shift plus an arrow) opens the note on key up", async () => {
  await load();
  select("Approach");
  document.dispatchEvent({ type: "keyup", key: "a", shiftKey: false, target: view });
  assert.equal(anno("-input"), undefined);
  document.dispatchEvent({ type: "keyup", key: "ArrowRight", shiftKey: true, target: view });
  assert.equal(document.activeElement, anno("-input"));
  blur(anno("-input"));
});

test("a selection across blocks opens nothing and does not reject, send feedback, or leave the page", async () => {
  await load();
  posts.length = 0;
  const bodies = view.all().filter((node) => node.className.split(/\s+/).includes("anno-body"));
  const start = textNodesOf(bodies[1])[0];
  const endNodes = textNodesOf(bodies[2]);
  const end = endNodes[endNodes.length - 1];
  selection.range = { startContainer: start, startOffset: 0, endContainer: end, endOffset: end.text.length };
  release();
  assert.equal(anno("-input"), undefined);
  const started = press("a");
  const rejected = press("r");
  assert.equal(started.stopped, true);
  assert.equal(rejected.stopped, true);
  assert.equal(posts.length, 0);
  assert.equal(button("reject").hidden, false);
  const back = press("Backspace");
  assert.equal(back.defaultPrevented, true);
  assert.equal(location.hash, "#/issue/I-1");
});

test("selecting text inside a saved note does not open another note", async () => {
  await load();
  posts.length = 0;
  pick("Approach");
  type(anno("-input"), "a");
  blur(anno("-input"));
  const text = textNodesOf(anno("-text"))[0];
  selection.range = { startContainer: text, startOffset: 0, endContainer: text, endOffset: text.text.length };
  release(anno("-text"));
  assert.equal(anno("-input"), undefined);
  assert.equal(anno("-text").textContent, "a");
  assert.equal(marks().length, 1);
  deleteNow();
});

test("a poll restores the comment caret and leaves another field focused", async () => {
  await load();
  pick("Approach");
  const input = anno("-input");
  type(input, "keep me");
  input.setSelectionRange(2, 2);
  await draw();
  const again = anno("-input");
  assert.equal(again.value, "keep me");
  assert.equal(document.activeElement, again);
  assert.equal(again.selectionStart, 2);
  view.querySelector("#note-revise").focus();
  await draw();
  assert.equal(anno("-input").value, "keep me");
  assert.equal(document.activeElement, view.querySelector("#note-revise"));
  blur(anno("-input"));
  deleteNow();
});

test("Approve clears orphaned notes so they do not return later", async () => {
  await load();
  pick("foo.js");
  type(anno("-input"), "x");
  blur(anno("-input"));
  text("Edit plan").click();
  type(view.querySelector("#plan-edit"), PLAN.replace("change", "rewrite"));
  text("Done").click();
  assert.equal(button("approve").hidden, false);
  posts.length = 0;
  button("approve").click();
  await tick();
  assert.equal(posts[0].action, "approve_plan");
  type(view.querySelector("#plan-edit"), PLAN);
  await load();
  assert.equal(marks().length, 0);
});

test("the note widget is there in every open state and gone once the issue is closed", async () => {
  const slot = (state) => {
    issue.state = state;
    return view.all().find((node) => node.className.split(/\s+/).includes("feed-compose"));
  };
  issue.related = { blocks: [], children: [] };
  try {
    let reference = null;
    for (const state of ["queued", "triaging", "ready", "building", "built", "reviewing", "reviewed", "merging", "review", "approved", "landing", "plan_review"]) {
      issue.state = state;
      await load();
      const compose = slot(state);
      assert.ok(compose?.querySelector("#note-comment"), `${state} has the widget`);
      const shape = `${compose.parent.className}|${compose.className}|${compose.parent.children.indexOf(compose)}`;
      reference ??= shape;
      assert.equal(shape, reference, `${state} keeps the same slot`);
    }
    for (const state of ["done", "rejected", "reverted", "split"]) {
      issue.state = state;
      await load();
      assert.equal(slot(state), undefined, `${state} has no widget`);
    }
  } finally {
    issue.related = { blocks: [] };
    issue.state = "plan_review";
  }
});

test("the plan feedback box takes the plan edge and both buttons are plan violet", async () => {
  await load();
  assert.ok(view.querySelector("#note-revise").classList.contains("edge-plan"));
  assert.ok(button("send-back").classList.contains("btn-plan"));
});
