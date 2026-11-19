// The plan approval card, drawn by the real issue view on a small fake DOM
// (there is no browser in the test suite) with the API stubbed.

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
    this.tag = tag; this.children = []; this.attrs = {}; this.listeners = {}; this.parent = null; this.value = ""; this.className = ""; this.hidden = false; this.disabled = false; this.checked = false;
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

const PLAN = "### Approach\n\n- change `foo.js`\n- add a test\n\n```\nnpm test\n```";
const issue = {
  id: "I-1", title: "Add a thing", state: "plan_review", risk: 5, plan: PLAN, type: "change",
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

const tick = () => new Promise((done) => setTimeout(done, 5));
const draw = async () => { forgetSignature(); await issueView("I-1"); await tick(); };
// A page load: nothing typed earlier is on screen.
const load = async () => { view.replaceChildren(); await draw(); };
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

test("plan-approval meta chips drop the state and label risk, type, agent, and author", async () => {
  await load();
  const meta = view.all().find((node) => node.className.includes("meta"));
  assert.deepEqual(chips(meta), ["Risk: 5", "Type: feature", "Agent: deep · high", "Created by: human"]);
  assert.ok(!meta.textContent.includes("Approve scope"));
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
  assert.ok(button("send-back").className.includes("go"));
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

test("the Approve plan button is purple", async () => {
  await load();
  assert.ok(button("approve").classList.contains("purple"));
});

test("the history note is indented with the feed and warns that triage may advance it", async () => {
  await load();
  const compose = view.all().find((node) => node.className.split(/\s+/).includes("feed-compose"));
  assert.ok(compose, "the note sits in the feed content column");
  const hint = compose.all().find((node) => node.className.split(/\s+/).includes("hint") && node.textContent.includes("triage"));
  assert.match(hint.textContent, /back to triage/);
  assert.match(hint.textContent, /Approve scope/);
  assert.match(hint.textContent, /Drop or paste images/);
  assert.ok(compose.querySelector("#note-comment"));
  assert.ok(compose.all().some((node) => node.tag === "button" && node.textContent === "Add note"));
});

// The plan's blocks: 0 the heading, 1 and 2 the list items, 3 the code block.
const anno = (name) => view.querySelector(`[data-anno="${name}"]`);
const rowOf = (node) => node.parent.parent.parent;

test("each plan block has a margin with Comment and Remove", async () => {
  await load();
  const rows = view.all().filter((node) => node.className.split(" ").includes("anno-row"));
  assert.equal(rows.length, 4);
  for (const index of [0, 1, 2, 3]) {
    assert.equal(anno(`${index}-comment`).textContent, "Comment");
    assert.equal(anno(`${index}-remove`).textContent, "Remove");
  }
});

test("comments and removals swap Approve for Send feedback and are sent with the free text", async () => {
  await load();
  posts.length = 0;
  anno("1-comment").click();
  type(anno("1-input"), "use bar.js ");
  assert.equal(button("approve").hidden, true);
  assert.equal(button("send-back").hidden, false);
  anno("1-save").click();
  assert.ok(view.all().some((node) => node.tag === "p" && node.textContent === "use bar.js"));
  assert.equal(anno("1-comment"), null);
  anno("2-remove").click();
  assert.ok(rowOf(anno("2-remove")).classList.contains("removed"));
  assert.equal(anno("2-remove").textContent, "Restore");
  type(view.querySelector("#note-revise"), "also the docs");
  button("send-back").click();
  await tick();
  assert.deepEqual(posts[0], { action: "revise_plan", text: '- Comment on "change `foo.js`": use bar.js\n- Remove: "add a test"\n\nOther feedback:\nalso the docs' });
  // Sent: the notes are gone and Approve is back.
  await load();
  assert.equal(button("approve").hidden, false);
  assert.equal(anno("2-remove").textContent, "Remove");
});

test("deleting the comment and restoring the block brings Approve back", async () => {
  await load();
  anno("0-comment").click();
  type(anno("0-input"), "rename");
  anno("0-save").click();
  anno("0-edit").click();
  assert.equal(anno("0-input").value, "rename");
  anno("0-save").click();
  anno("0-delete").click();
  assert.equal(button("approve").hidden, false);
  anno("3-remove").click();
  assert.equal(button("approve").hidden, true);
  anno("3-remove").click();
  assert.equal(rowOf(anno("3-remove")).classList.contains("removed"), false);
  assert.equal(button("approve").hidden, false);
  assert.equal(button("send-back").hidden, true);
});

test("a redraw keeps the notes and the button swap", async () => {
  await load();
  anno("2-remove").click();
  await draw();
  assert.equal(anno("2-remove").textContent, "Restore");
  assert.equal(button("approve").hidden, true);
  anno("2-remove").click();
  assert.equal(button("approve").hidden, false);
});

test("a note on a block the plan edit changed is dropped", async () => {
  await load();
  anno("1-remove").click();
  text("Edit plan").click();
  type(view.querySelector("#plan-edit"), PLAN.replace("change", "rewrite"));
  text("Done").click();
  assert.equal(anno("1-remove").textContent, "Remove");
  assert.equal(button("approve").hidden, false);
  // Back to the original text, the note is there again; clear it.
  text("Edit plan").click();
  type(view.querySelector("#plan-edit"), PLAN);
  text("Done").click();
  assert.equal(anno("1-remove").textContent, "Restore");
  anno("1-remove").click();
});

test("comment fields do not share a data-keep key", async () => {
  await load();
  anno("0-comment").click();
  assert.equal(anno("0-input").attrs["data-keep"], undefined);
  type(anno("0-input"), "first");
  anno("0-save").click();
  anno("1-comment").click();
  assert.equal(anno("1-input").value, "");
  assert.equal(anno("1-input").attrs["data-keep"], undefined);
  anno("1-save").click();
  anno("0-delete").click();
});

test("a poll with an edited plan keeps an open comment", async () => {
  await load();
  text("Edit plan").click();
  type(view.querySelector("#plan-edit"), `${PLAN}\n\nExtra.`);
  text("Done").click();
  anno("0-comment").click();
  type(anno("0-input"), "keep me");
  await draw();
  assert.equal(anno("0-input").value, "keep me");
  assert.equal(button("approve").hidden, true);
  anno("0-save").click();
  anno("0-delete").click();
  text("Edit plan").click();
  type(view.querySelector("#plan-edit"), PLAN);
  text("Done").click();
});

test("Reject sends margin notes and clears them", async () => {
  await load();
  posts.length = 0;
  anno("1-remove").click();
  button("reject").click();
  await tick();
  assert.equal(posts[0].action, "reject");
  assert.equal(posts[0].text, '- Remove: "change `foo.js`"');
  await load();
  assert.equal(anno("1-remove").textContent, "Remove");
  assert.equal(button("approve").hidden, false);
});

test("Approve clears orphaned notes so they do not return later", async () => {
  await load();
  anno("1-remove").click();
  text("Edit plan").click();
  type(view.querySelector("#plan-edit"), PLAN.replace("change", "rewrite"));
  text("Done").click();
  assert.equal(button("approve").hidden, false);
  posts.length = 0;
  button("approve").click();
  await tick();
  assert.equal(posts[0].action, "approve_plan");
  // Same issue id, original plan again: the orphaned removal must be gone.
  type(view.querySelector("#plan-edit"), PLAN);
  await load();
  assert.equal(anno("1-remove").textContent, "Remove");
});
