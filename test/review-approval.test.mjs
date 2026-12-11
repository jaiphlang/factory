// The change review card, drawn by the real issue view on a small fake DOM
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

const issue = {
  id: "I-1", title: "Add a thing", state: "review", safety: 6, patch: { check: "passed", insertions: 5, deletions: 2, files: 1 },
  review: { status: "approve", summary: "Looks fine.", notes: "Small notes." },
  merge: { reasons: ["Medium risk"] }, base_branch: "main", type: "change", kind: "feature",
  tier: "deep", effort: "high", source: "human",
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
const load = async (rec = "approve") => {
  issue.review.status = rec;
  view.replaceChildren();
  await draw();
};
const type = (node, text) => { node.value = text; node.dispatchEvent({ type: "input" }); };
const button = (name) => view.querySelector(`[data-cmd="${name}"]`);
const card = () => view.querySelector("section");
const text = (label) => view.all().find((node) => node.tag === "button" && node.textContent.startsWith(label));
const label = (name) => view.all().find((node) => node.tag === "label" && node.textContent.includes(name));
const chips = (node) => node.children.filter((child) => child.tag === "span" && child.className.includes("chip")).map((child) => child.textContent);

test("the card stacks recommendation, reasons, a labeled field, and no agent bubble", async () => {
  await load();
  const decision = view.all().find((node) => node.className.includes("decision"));
  assert.ok(!decision.all().some((node) => node.className.includes("kicker")));
  assert.ok(!decision.all().some((node) => node.className.includes("bubble")));
  assert.ok(!decision.textContent.includes("The reviewing agent recommends"));
  assert.ok(decision.textContent.includes("Recommended:approve and merge"));
  assert.ok(decision.all().some((node) => node.className === "verdict-text verdict-approve" && node.textContent === "approve and merge"));
  assert.ok(view.all().some((node) => node.className === "chip run-status ok" && node.textContent === "Agent: Approve"));
  assert.ok(view.all().some((node) => node.className === "chip run-status ok" && /^\+\d+$/.test(node.textContent)));
  assert.ok(decision.textContent.includes("Looks fine."));
  assert.ok(decision.textContent.includes("Small notes."));
  assert.ok(decision.textContent.includes("Why it was not merged automatically"));
  assert.ok(decision.textContent.includes("Medium risk"));
  assert.ok(decision.all().some((node) => node.tag === "label" && node.textContent === "Requested changes"));
  const rec = decision.all().find((node) => node.className.split(/\s+/).includes("rec"));
  const why = decision.all().find((node) => node.className.split(/\s+/).includes("why"));
  const field = decision.all().find((node) => node.tag === "label" && node.textContent === "Requested changes");
  assert.ok(decision.all().indexOf(rec) < decision.all().indexOf(why));
  assert.ok(decision.all().indexOf(why) < decision.all().indexOf(field));
});

test("the review's reason sits above the summary for approve, reject and unsure", async () => {
  issue.review.reason = "Because of the reason.";
  for (const rec of ["approve", "reject", "unsure"]) {
    await load(rec);
    const rec_ = view.all().find((node) => node.className.split(/\s+/).includes("rec"));
    const all = rec_.all();
    const reason = all.find((node) => node.className === "verdict-reason");
    const summary = all.find((node) => node.textContent === "Looks fine.");
    assert.equal(reason.textContent, "Because of the reason.");
    assert.ok(all.indexOf(reason) < all.indexOf(summary));
  }
  delete issue.review.reason;
  await load();
  assert.ok(!view.all().some((node) => node.className === "verdict-reason"));
  assert.ok(view.textContent.includes("Looks fine."));
});

test("approval meta chips drop the state and label safety, type, agent, and author", async () => {
  await load();
  const meta = view.all().find((node) => node.className.includes("meta"));
  assert.deepEqual(chips(meta), ["Safety: 6", "Type: feature", "Agent: deep · high", "Created by: human"]);
  assert.ok(!meta.textContent.includes("Changes to review"));
  assert.ok(meta.textContent.includes("opened"));
});

test("Open next sits on the same row as the buttons", async () => {
  await load();
  const row = button("reject").parent;
  assert.equal(label("Open next issue that needs me").parent, row);
  assert.ok(row.className.includes("actions"));
});

test("typing feedback swaps Approve and merge for Request changes", async () => {
  await load();
  posts.length = 0;
  const field = view.querySelector("#note-changes");
  assert.equal(button("approve").hidden, false);
  assert.equal(button("send-back").hidden, true);
  type(field, "  ");
  assert.equal(button("approve").hidden, false);
  type(field, "rename it");
  assert.equal(button("approve").hidden, true);
  assert.equal(button("send-back").hidden, false);
  assert.equal(button("send-back").textContent, "Request changes");
  assert.ok(button("send-back").className.includes("btn-review"));
  hooks.commands = [];
  button("send-back").click();
  await tick();
  assert.deepEqual(posts[0], { action: "request_changes", text: "rename it" });
  type(field, "");
  assert.equal(button("approve").hidden, false);
  assert.equal(button("send-back").hidden, true);
});

test("Reject sends the typed text", async () => {
  await load();
  posts.length = 0;
  type(view.querySelector("#note-changes"), "no");
  hooks.commands = [];
  button("reject").click();
  await tick();
  assert.deepEqual(posts[0], { action: "reject", text: "no" });
});

test("the approve shortcut does nothing while Approve is hidden", async () => {
  await load();
  const { buildCommands } = await import("../web/views/commands.js");
  const approve = buildCommands().find((command) => command.id === "issue-approve");
  assert.equal(approve.when(), true);
  const field = view.querySelector("#note-changes");
  type(field, "needs work");
  assert.equal(approve.when(), false);
  type(field, "");
  assert.equal(approve.when(), true);
});

test("a reject recommendation disables Approve until Ignore is checked", async () => {
  await load("reject");
  const { buildCommands } = await import("../web/views/commands.js");
  const approve = buildCommands().find((command) => command.id === "issue-approve");
  const box = label("Ignore recommended rejection").querySelector("input");
  assert.ok(view.textContent.includes("Recommended:reject"));
  assert.ok(view.all().some((node) => node.className === "verdict-text verdict-reject"));
  assert.ok(view.all().some((node) => node.className === "chip bad" && node.textContent === "Agent: Reject"));
  assert.equal(button("approve").disabled, true);
  assert.equal(approve.when(), false);
  assert.ok(view.all().indexOf(box) < view.all().indexOf(button("approve")));
  assert.notEqual(label("Ignore recommended rejection").parent, button("approve").parent);
  const field = view.querySelector("#note-changes");
  type(field, "rename it");
  assert.equal(button("approve").hidden, true);
  assert.equal(button("send-back").hidden, false);
  type(field, "");
  assert.equal(button("approve").hidden, false);
  assert.equal(button("approve").disabled, true);
  box.checked = true;
  box.dispatchEvent({ type: "change", target: box });
  assert.equal(button("approve").disabled, false);
  assert.equal(approve.when(), true);
  box.checked = false;
  box.dispatchEvent({ type: "change", target: box });
  assert.equal(button("approve").disabled, true);
});

test("approving a child's result is the keyboard primary", async () => {
  const saved = { state: issue.state, patch: issue.patch, summary: issue.summary, delegated: issue.delegated };
  issue.state = "review";
  issue.patch = null;
  issue.summary = "Done on the child.";
  issue.delegated = { child: "web", issue: "I-9", state: "done" };
  try {
    await load();
    const approve = button("approve");
    assert.equal(approve.hidden, false);
    assert.equal(approve.disabled, false);
    assert.ok(approve.textContent.startsWith("Approve"));
    assert.equal(approve.textContent.includes("merge"), false);
    assert.ok("data-primary" in approve.attrs);
    assert.ok(view.textContent.includes("Done on web as I-9"));
    assert.ok(view.textContent.includes("nothing is merged here"));
  } finally {
    Object.assign(issue, saved);
  }
});

test("a child's result is accepted when an earlier patch remains", async () => {
  const saved = { state: issue.state, patch: issue.patch, summary: issue.summary, delegated: issue.delegated };
  issue.state = "review";
  issue.patch = { check: "failed", files: 1, insertions: 2, deletions: 0 };
  issue.summary = "Done on the child.";
  issue.delegated = { child: "web", issue: "I-9", state: "done" };
  try {
    await load();
    const approve = button("approve");
    assert.equal(approve.hidden, false);
    assert.equal(approve.disabled, false);
    assert.ok(approve.textContent.startsWith("Approve"));
    assert.equal(approve.textContent.includes("merge"), false);
    assert.equal(view.textContent.includes("Merge this patch?"), false);
    assert.equal(view.textContent.includes("does not pass"), false);
    assert.ok(view.textContent.includes("nothing is merged here"));
  } finally {
    Object.assign(issue, saved);
  }
});

test("a delegated network error shows an icon, text and a border", async () => {
  const saved = { state: issue.state, delegated: issue.delegated };
  issue.state = "delegated";
  issue.delegated = { child: "web", issue: "I-9", state: "building", error: 'cannot reach child "web" at http://child.test' };
  try {
    await load();
    const error = view.all().find((node) => node.className.split(/\s+/).includes("field-error"));
    assert.ok(error);
    assert.equal(error.attrs.role, "status");
    assert.match(error.textContent, /cannot reach child "web" at http:\/\/child\.test\. The next check tries again\./);
    assert.match(view.textContent, /Delegated to web as I-9/);
    assert.match(view.textContent, /Building/);
    assert.match(view.textContent, /Stays delegated; the child keeps the work/);
  } finally {
    Object.assign(issue, saved);
  }
});

test("unsure does not disable Approve", async () => {
  await load("unsure");
  assert.equal(button("approve").disabled, false);
  assert.equal(label("Ignore recommended rejection"), undefined);
  assert.ok(view.textContent.includes("Recommended:unsure"));
  assert.ok(view.all().some((node) => node.className === "verdict-text verdict-other"));
  assert.ok(view.all().some((node) => node.className === "chip yellow" && node.textContent === "Agent: Unsure"));
});

test("the review feedback box takes the review edge; Request changes is review yellow and Approve and merge approve green", async () => {
  await load();
  assert.ok(view.querySelector("#note-changes").classList.contains("edge-review"));
  assert.ok(button("approve").classList.contains("btn-approve"));
  assert.ok(button("send-back").classList.contains("btn-review"));
});
