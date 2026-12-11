// The History folds the field changes a triage settle made into that state
// entry as tags; other field changes stay as entries of their own.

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
    this.tag = tag; this.children = []; this.attrs = {}; this.listeners = {}; this.parent = null; this.value = ""; this.className = ""; this.hidden = false;
    this.style = { setProperty() {} };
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
  getAttribute(key) { return this.attrs[key] ?? null; }
  removeAttribute(key) { delete this.attrs[key]; }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  dispatchEvent(event) {
    for (const fn of this.listeners[event.type] ?? []) fn(event);
    this.parent?.dispatchEvent?.(event);
  }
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

globalThis.Node = FakeNode;
globalThis.document = {
  documentElement: new Element("html"),
  createElement: (tag) => new Element(tag),
  createElementNS: (ns, tag) => new Element(tag),
  createTextNode: (text) => new Text(text),
  getElementById: () => null,
  activeElement: null,
};
globalThis.window = { scrollY: 0, scrollTo() {} };
globalThis.location = { hash: "#/" };
globalThis.localStorage = { getItem: () => null, setItem() {} };

const field = (at, f, from, to, by) => ({ at, by, field: f, from, to, note: `${f} ${from} → ${to}` });
const ready = { at: "2026-01-01T00:00:03Z", by: "triage", to: "ready", note: "planned; plan auto-approved (safety 9)" };
const triaged = [
  field("2026-01-01T00:00:01Z", "safety", "", "9", "triage"),
  field("2026-01-01T00:00:01Z", "priority", "medium", "high", "triage"),
  field("2026-01-01T00:00:02Z", "tier", "", "quick", "triage"),
  field("2026-01-01T00:00:02Z", "effort", "", "low", "triage"),
  field("2026-01-01T00:00:02Z", "after", "", "I-0042", "triage"),
  ready,
];
const render = async (history, thread = []) => (await import("../web/views/timeline.js")).timeline({ history, thread, runs: [] });

const chipsOf = (node) => node.all().filter((el) => /\bchip\b/.test(el.className));

test("triage field changes fold into the Ready to build entry as tags", async () => {
  const view = await render(triaged);
  assert.equal(view.all().filter((node) => node.tag === "li").length, 1);
  const text = view.textContent;
  assert.match(text, /Ready to build · planned; plan auto-approved/);
  assert.doesNotMatch(text, /\(safety/);
  for (const tag of ["Safety: 9", "High priority", "quick · low", "After I-0042"]) assert.ok(text.includes(tag), tag);
  const chips = chipsOf(view);
  const safety = chips.find((el) => el.textContent === "Safety: 9");
  const priority = chips.find((el) => el.textContent === "High priority");
  const agent = chips.find((el) => el.textContent === "quick · low");
  assert.equal(safety.className, "chip scaled scale-2");
  assert.equal(priority.className, "chip scaled scale-8");
  assert.equal(agent.className, "chip");
  const link = view.all().find((node) => node.tag === "a");
  assert.equal(link.attrs.href, "#/issue/I-0042");
  assert.equal(link.attrs.title, undefined);
});

test("a later manual change is its own entry", async () => {
  const view = await render([...triaged, field("2026-01-01T00:00:09Z", "safety", "9", "6", "human")]);
  const rows = view.all().filter((node) => node.tag === "li");
  assert.equal(rows.length, 2);
  assert.match(rows[1].textContent, /Safety: 9 -> Safety: 6 · human/);
  const chips = chipsOf(rows[1]);
  assert.equal(chips[0].textContent, "Safety: 9");
  assert.equal(chips[0].className, "chip scaled scale-2");
  assert.equal(chips[1].textContent, "Safety: 6");
  assert.equal(chips[1].className, "chip scaled scale-5");
});

test("a later priority change uses the standard chip", async () => {
  const view = await render([...triaged, field("2026-01-01T00:00:09Z", "priority", "medium", "high", "human")]);
  const rows = view.all().filter((node) => node.tag === "li");
  assert.equal(rows.length, 2);
  const chips = chipsOf(rows[1]);
  assert.equal(chips[0].textContent, "Medium priority");
  assert.equal(chips[0].className, "chip scaled scale-5");
  assert.equal(chips[1].textContent, "High priority");
  assert.equal(chips[1].className, "chip scaled scale-8");
});

test("a triage change with no state change after it stays separate", async () => {
  const view = await render(triaged.slice(0, 1));
  assert.match(view.textContent, /no safety -> Safety: 9 · triage/);
  const chips = chipsOf(view);
  assert.equal(chips[0].textContent, "no safety");
  assert.equal(chips[0].className, "chip");
  assert.equal(chips[1].textContent, "Safety: 9");
  assert.equal(chips[1].className, "chip scaled scale-2");
});

test("an empty from-value is no priority, not medium", async () => {
  const view = await render([field("2026-01-01T00:00:01Z", "priority", "", "high", "human")]);
  assert.match(view.textContent, /no priority -> High priority/);
  assert.doesNotMatch(view.textContent, /Medium priority/);
  const chips = chipsOf(view);
  assert.equal(chips[0].textContent, "no priority");
  assert.equal(chips[0].className, "chip");
  assert.equal(chips[1].textContent, "High priority");
  assert.equal(chips[1].className, "chip scaled scale-8");
});

test("a history without field entries renders as before", async () => {
  const view = await render([ready]);
  assert.equal(view.all().filter((node) => node.tag === "li").length, 1);
  assert.match(view.textContent, /Ready to build · planned; plan auto-approved \(safety 9\)/);
});

const settleFields = (at) => [
  field(at, "safety", "", "4", "triage"),
  field(at, "tier", "", "quick", "triage"),
  field(at, "effort", "", "medium", "triage"),
];

const settleCases = [
  ["plan review", "plan_review", "planned; plan needs approval (safety 4)", "Needs your approval", null],
  ["needs an answer", "needs_info", "triage needs an answer", "Needs your answer", { kind: "question", text: "Which database?" }],
  ["split", "split", "split into I-0002, I-0003", "Split", { kind: "split", text: "Split into two issues." }],
  ["a decline", "rejected", "declined at triage", "Rejected", { kind: "declined", text: "Out of scope." }],
];

for (const [name, to, note, label, message] of settleCases) {
  test(`${name} renders as one state entry with tags and no trailing (safety N)`, async () => {
    const history = [
      ...settleFields("2026-01-01T00:00:01Z"),
      { at: "2026-01-01T00:00:03Z", by: "agent", to, note },
    ];
    const thread = message ? [{ at: "2026-01-01T00:00:02Z", by: "agent", kind: message.kind, text: message.text }] : [];
    const view = await render(history, thread);
    const rows = view.all().filter((node) => node.tag === "li");
    const shown = note.replace(/ \(safety 4\)$/, "");
    const state = rows.find((row) => row.textContent.includes(`${label} · ${shown}`));
    assert.equal(rows.length, message ? 2 : 1);
    assert.ok(state, `${label} · ${shown}`);
    assert.doesNotMatch(state.textContent, /\(safety/);
    for (const tag of ["Safety: 4", "quick · medium"]) assert.ok(state.textContent.includes(tag), tag);
    if (message) assert.ok(view.textContent.includes(message.text));
  });
}

test("two writes of one field in a settle show the value it ended on", async () => {
  const view = await render([
    field("2026-01-01T00:00:01Z", "safety", "", "9", "triage"),
    field("2026-01-01T00:00:01Z", "safety", "9", "4", "triage"),
    { at: "2026-01-01T00:00:03Z", by: "agent", to: "plan_review", note: "planned; plan needs approval (safety 4)" },
  ]);
  assert.equal(view.all().filter((node) => node.tag === "li").length, 1);
  assert.match(view.textContent, /Safety: 4/);
  assert.doesNotMatch(view.textContent, /Safety: 9/);
});

test("a run card leads with its phase tag, then a soft run status", async () => {
  const view = (await import("../web/views/timeline.js")).timeline({ history: [], thread: [], runs: [
    { run_id: "r1", def: "review", status: "succeeded", started_at: "2026-01-01T00:00:00Z" },
    { run_id: "r2", def: "resolve_sync", status: "cancelled", started_at: "2026-01-01T00:01:00Z" },
  ] });
  const nodes = [view].flat().flatMap((node) => (node.all ? [node, ...node.all()] : []));
  const summaries = nodes.filter((node) => node.tag === "summary");
  const tags = (summary) => summary.children.filter((child) => child.className?.startsWith("chip")).map((child) => [child.className.trim(), child.textContent]);
  const review = summaries.find((summary) => summary.textContent.includes("Review"));
  assert.deepEqual(tags(review).slice(0, 2), [["chip phase phase-review", "Review"], ["chip run-status ok", "Succeeded"]]);
  const sync = summaries.find((summary) => summary.textContent.includes("Sync"));
  assert.deepEqual(tags(sync)[0], ["chip", "Sync"]);
  assert.ok(!nodes.some((node) => node.tag === "strong" && node.className === "mono"));
});

test("history written before safety keeps its risk rows as they were, as plain chips", async () => {
  const view = await render([
    field("2026-01-01T00:00:01Z", "risk", "2", "5", "human"),
    { at: "2026-01-01T00:00:03Z", by: "triage", to: "ready", note: "planned; plan auto-approved (risk 5)" },
  ]);
  assert.match(view.textContent, /risk 2 -> risk 5 · human/);
  assert.doesNotMatch(view.textContent, /Safety:/);
  for (const chip of chipsOf(view).filter((node) => /^risk /.test(node.textContent))) assert.equal(chip.className, "chip");
});
