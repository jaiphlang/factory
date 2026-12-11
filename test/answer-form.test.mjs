// The form triage may ask its question with, drawn by the real issue view
// on a small fake DOM (there is no browser in the test suite) with the API
// stubbed: the inputs it draws, labels shown as text, and what Send answer
// posts.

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
  after(node) { node.parent = this.parent; this.parent.children.splice(this.parent.children.indexOf(this) + 1, 0, node); }
  remove() { this.parent.children.splice(this.parent.children.indexOf(this), 1); }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  setAttribute(key, value) { this.attrs[key] = String(value); }
  removeAttribute(key) { delete this.attrs[key]; }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  dispatchEvent(event) {
    event.target ??= this;
    for (const fn of this.listeners[event.type] ?? []) fn(event);
    this.parent?.dispatchEvent?.(event);
  }
  click() { this.dispatchEvent({ type: "click" }); }
  focus() { globalThis.document.activeElement = this; }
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

const MARKUP = "<img src=x onerror=alert(1)>";
const FORM = [
  { id: "module", label: `Which module? ${MARKUP}`, type: "radio", options: ["server", "<b>web</b>"], required: true, default: "" },
  { id: "checks", label: "Which checks", type: "checkbox", options: ["unit", "end to end"], required: false, default: ["unit"] },
  { id: "tier", label: "Tier", type: "select", options: ["quick", "deep"], required: false, default: "deep" },
  { id: "notes", label: "Anything else?", type: "text", options: [], required: false, default: "" },
];
let issue;
const posted = [];
globalThis.fetch = async (url, options = {}) => {
  if (options.method === "POST") posted.push({ url, body: JSON.parse(options.body) });
  const body = url === "/api/issues/I-1" ? issue
    : url === "/api/status" ? { needs_you: [], setup: [], usage: { state: "ok" }, budget: {}, clone: {}, paused: false, policy: {} }
    : {};
  return { ok: true, status: 200, text: async () => JSON.stringify(body) };
};

const { issueView } = await import("../web/views/issue.js");
const { answerText, missing } = await import("../web/views/answer-form.js");
const { forgetSignature, view } = await import("../web/lib/state.js");

const tick = () => new Promise((done) => setTimeout(done, 5));
const load = async (form) => {
  issue = {
    id: "I-1", title: "Pick a module", state: "needs_info", question: "Where should this live?", form,
    safety: 6, type: "change", kind: "feature", source: "human",
    created_at: "2026-01-01T00:00:00Z", history: [], thread: [], runs: [], body: "Please.", related: { blocks: [] },
  };
  posted.length = 0;
  forgetSignature();
  view.replaceChildren();
  await issueView("I-1");
  await tick();
};
const inputs = (type) => view.querySelectorAll("input").filter((input) => input.attrs.type === type);
const send = async () => {
  view.querySelector('[data-cmd="answer"]').click();
  await tick();
};

test("a question with a form shows radio, checkbox, select and text inputs, and the text box", async () => {
  await load(FORM);
  assert.deepEqual(inputs("radio").map((input) => input.value), ["server", "<b>web</b>"]);
  assert.deepEqual(inputs("checkbox").map((input) => [input.value, "checked" in input.attrs]), [["unit", true], ["end to end", false]]);
  const select = view.querySelector("#form-I-1-tier");
  assert.deepEqual(select.children.map((option) => option.textContent), ["Choose…", "quick", "deep"]);
  assert.equal(select.value, "deep");
  assert.equal(inputs("text").length, 1);
  assert.ok(view.querySelector("#note-answer"), "the free-text box stays as an alternative");
  assert.ok(view.querySelectorAll("label").some((label) => label.attrs.for === "note-answer" && /optional/.test(label.textContent)));
});

test("markup in a label or an option is shown as text", async () => {
  await load(FORM);
  assert.equal(view.querySelectorAll("img").length, 0);
  assert.equal(view.querySelectorAll("b").length, 0);
  assert.ok(view.querySelector("legend").textContent.includes(MARKUP));
  assert.ok(view.querySelectorAll("label").some((label) => label.textContent === "<b>web</b>"));
  assert.doesNotMatch(readFileSync(new URL("../web/views/answer-form.js", import.meta.url), "utf8"), /innerHTML|insertAdjacentHTML|outerHTML/);
});

test("a required choice left empty is marked and nothing is sent", async () => {
  await load(FORM);
  await send();
  assert.equal(posted.length, 0);
  const error = view.querySelector("fieldset").nextElementSibling;
  assert.ok(error.classList.contains("field-error"));
  assert.match(error.textContent, /Pick or type an answer/);
});

test("Send answer posts the picks as label and value lines, with the comment", async () => {
  await load(FORM);
  const [server] = inputs("radio");
  server.checked = true;
  server.dispatchEvent({ type: "change" });
  for (const box of inputs("checkbox")) box.checked = true;
  inputs("checkbox")[1].dispatchEvent({ type: "change" });
  inputs("text")[0].dispatchEvent({ type: "input", target: { value: "  keep it small " } });
  view.querySelector("#note-answer").value = "Thanks.";
  await send();
  assert.deepEqual(posted, [{ url: "/api/issues/I-1/action", body: {
    action: "answer",
    text: `- Which module? ${MARKUP}: server\n- Which checks: unit, end to end\n- Tier: deep\n- Anything else? keep it small\n\nThanks.`,
  } }]);
});

test("a typed answer stands in for the form", async () => {
  await load(FORM);
  view.querySelector("#note-answer").value = "Neither; put it in the CLI.";
  await send();
  assert.equal(posted.length, 1);
  assert.match(posted[0].body.text, /^- Which module\? .*: \(no answer\)\n[\s\S]*\n\nNeither; put it in the CLI\.$/);
});

test("a recommendation shows a badge and the reason as text, and selects nothing", async () => {
  await load([
    { id: "module", label: "Module", type: "radio", options: ["server", "web"], required: false, default: "", recommended: "web", why: `Closest to the UI ${MARKUP}` },
    { id: "checks", label: "Checks", type: "checkbox", options: ["unit", "e2e"], required: false, default: [], recommended: ["unit"], why: "Cheap." },
    { id: "tier", label: "Tier", type: "select", options: ["quick", "deep"], required: false, default: "", recommended: "deep", why: "Risky area." },
    { id: "notes", label: "Notes", type: "text", options: [], required: false, default: "" },
  ]);
  const badges = view.querySelectorAll("span").filter((node) => node.className === "badge recommended");
  assert.equal(badges.length, 3);
  const labelOf = (value) => view.querySelectorAll("label").find((label) => label.children.some((child) => child.value === value));
  assert.ok(labelOf("web").textContent.endsWith("Recommended"));
  assert.ok(!labelOf("server").textContent.includes("Recommended"));
  assert.ok(view.textContent.includes(`Closest to the UI ${MARKUP}`));
  assert.ok(view.textContent.includes("Risky area."));
  assert.equal(view.querySelectorAll("img").length, 0);
  assert.ok(inputs("radio").every((input) => !("checked" in input.attrs) && !input.checked));
  assert.ok(inputs("checkbox").every((input) => !("checked" in input.attrs)));
  assert.equal(view.querySelector("#form-I-1-tier").value, "");
});

test("a form without recommendations shows no badge", async () => {
  await load(FORM);
  assert.equal(view.querySelectorAll("span").filter((node) => /recommended/.test(node.className)).length, 0);
  assert.ok(!view.textContent.includes("Recommended"));
});

test("an issue without a form shows the plain question as before", async () => {
  await load(null);
  assert.equal(view.querySelector("fieldset"), null);
  assert.equal(view.querySelectorAll("div").filter((node) => node.className === "answer-form").length, 0);
  assert.equal(view.querySelector("#note-answer").attrs.placeholder, "Your answer");
  view.querySelector("#note-answer").value = "The parser.";
  await send();
  assert.deepEqual(posted.map((entry) => entry.body), [{ action: "answer", text: "The parser." }]);
});

test("answers serialise to readable lines, and required fields are checked", () => {
  const form = [
    { id: "a", label: "Colour", type: "radio", options: ["red", "blue"], required: true, default: "" },
    { id: "b", label: "Sizes:", type: "checkbox", options: ["S", "M"], required: true, default: [] },
    { id: "c", label: "Name", type: "text", options: [], required: false, default: "" },
  ];
  assert.deepEqual(missing(form, {}), ["a", "b"]);
  assert.deepEqual(missing(form, { a: "red", b: ["M"] }), []);
  assert.deepEqual(missing(form, { a: "green", b: ["XL"] }), ["a", "b"], "a value that is not an option does not count");
  assert.equal(answerText(form, { a: "blue", b: ["S", "M"], c: "two\nlines" }), "- Colour: blue\n- Sizes: S, M\n- Name: two lines");
  assert.equal(answerText(form, {}, "  see above  "), "- Colour: (no answer)\n- Sizes: (no answer)\n- Name: (no answer)\n\nsee above");
});
