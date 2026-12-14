// An issue can name other issues by id; triage and build get their content,
// and the UI links the ids.

import assert from "node:assert/strict";
import { test } from "node:test";

import { builderFeedback } from "../server/factory/requests.mjs";
import { mergeDecision } from "../server/factory/gates.mjs";
import { referencedIssues, stageCall } from "../server/factory/stages.mjs";

const issue = (id, fields = {}) => ({ id, title: `Title of ${id}`, state: "done", body: "", plan: "", feedback: "", thread: [], type: "change", commit: "", reverted_by: "", untrusted: "", external: null, ...fields });

function fakeFactory(others) {
  const issues = new Map(others.map((other) => [other.id, other]));
  const passed = [];
  const factory = {
    check: "npm test",
    store: { getIssue: (id) => issues.get(id) ?? null },
    forAgent: (text) => {
      passed.push(text);
      return text;
    },
    handoff: () => "",
    triageContext: () => "the backlog",
    referencedIssues: (target) => referencedIssues(factory, target),
    builderFeedback: (target) => builderFeedback(factory, target),
    passed,
  };
  return factory;
}

test("ids in the body, feedback, plan and human notes are found once each, in order", () => {
  const factory = fakeFactory([issue("I-0001"), issue("I-0002"), issue("I-0003"), issue("I-0004")]);
  const text = referencedIssues(factory, issue("I-0010", {
    body: "Like I-0002 and #I-0001, see I-0002 again.",
    feedback: "Also I-0003.",
    plan: "Builds on I-0001.",
    thread: [{ by: "human", text: "I reverted I-0004" }, { by: "agent", text: "I-0005" }],
  }));
  assert.match(text, /^## Referenced issues \(read-only context\)/);
  assert.deepEqual(text.match(/^### I-\d+/gm), ["### I-0002", "### I-0001", "### I-0003", "### I-0004"]);
  assert.match(text, /### I-0002: Title of I-0002\nState: done/);
});

test("the issue's own id, unknown ids and look-alikes add nothing", () => {
  const factory = fakeFactory([issue("I-0010")]);
  assert.equal(referencedIssues(factory, issue("I-0010", { body: "This is I-0010. See I-9999, XI-0001 and I-12." })), "");
  assert.equal(referencedIssues(factory, { id: "I-0011", title: "old" }), "");
});

test("at most five issues are included", () => {
  const others = ["I-0001", "I-0002", "I-0003", "I-0004", "I-0005", "I-0006", "I-0007"].map((id) => issue(id));
  const text = referencedIssues(fakeFactory(others), issue("I-0010", { body: others.map((other) => other.id).join(" ") }));
  assert.equal(text.match(/^### /gm).length, 5);
  assert.doesNotMatch(text, /I-0006|I-0007/);
});

test("marks still inherit from a sixth named id the prompt omits", () => {
  const harmless = ["I-0001", "I-0002", "I-0003", "I-0004", "I-0005"].map((id) => issue(id));
  const untrusted = issue("I-0006", { external: { type: "github", trusted: false } });
  const target = issue("I-0010", { body: [...harmless, untrusted].map((other) => other.id).join(" ") });
  const text = referencedIssues(fakeFactory([...harmless, untrusted]), target);
  assert.equal(text.match(/^### /gm).length, 5);
  assert.doesNotMatch(text, /I-0006/);
  assert.equal(target.untrusted, "I-0006");
  const decision = mergeDecision({ policy: { min_safety: 1, auto_land: "low", auto_land_max_lines: 200, sensitive_paths: [] } },
    { ...target, safety: 10, review: { status: "approve" }, patch: { check: "passed" } }, { lines: 1, paths: ["a.js"] });
  assert.equal(decision.auto, false);
  assert.match(decision.reasons.join(), /includes input from I-0006/);
});

test("a referenced plan is clipped, and the request is used when there is no plan", () => {
  const factory = fakeFactory([issue("I-0001", { plan: "p".repeat(20000) }), issue("I-0002", { body: "the request" })]);
  const text = referencedIssues(factory, issue("I-0010", { body: "I-0001 I-0002" }));
  assert.ok(text.length < 7000);
  assert.match(text, /Plan:\np{6000}\n… \(truncated\)/);
  assert.match(text, /Request:\nthe request/);
});

test("a reverted issue says so, with its commit and the revert", () => {
  const factory = fakeFactory([issue("I-0042", { state: "reverted", commit: "abc123", reverted_by: "def456", plan: "Do it this way." })]);
  const text = referencedIssues(factory, issue("I-0050", { body: "I reverted I-0042, do it another way" }));
  assert.match(text, /State: reverted\nUndone: it landed as abc123 and was taken out by def456\./);
  assert.match(text, /Do it this way\./);
});

test("referencing untrusted input marks this issue, so it never merges without a human", () => {
  const external = issue("I-0001", { external: { type: "github", trusted: false } });
  const folded = issue("I-0002", { untrusted: "I-0001" });
  const target = issue("I-0010", { body: "I-0002" });
  const text = referencedIssues(fakeFactory([external, folded]), target);
  assert.match(text, /Untrusted: it includes input from I-0001/);
  assert.equal(target.untrusted, "I-0001");
  const decision = mergeDecision({ policy: { min_safety: 1, auto_land: "low", auto_land_max_lines: 200, sensitive_paths: [] } },
    { ...target, safety: 10, review: { status: "approve" }, patch: { check: "passed" } }, { lines: 1, paths: ["a.js"] });
  assert.equal(decision.auto, false);
  assert.match(decision.reasons.join(), /includes input from I-0001/);

  const trusted = issue("I-0011", { body: "I-0003" });
  referencedIssues(fakeFactory([issue("I-0003", { external: { type: "github", trusted: true } })]), trusted);
  assert.equal(trusted.untrusted, "");
});

test("triage and build receive the block through forAgent", async () => {
  const factory = fakeFactory([issue("I-0042", { state: "reverted", commit: "abc", reverted_by: "def", plan: "Old plan." })]);
  const target = issue("I-0050", { state: "queued", body: "Redo I-0042", plan: "New plan." });
  const [, triage] = await stageCall(factory, "triage", target);
  assert.match(triage.context, /^the backlog\n\n## Referenced issues \(read-only context\)/);
  assert.match(triage.context, /Old plan\./);
  const [def, build] = await stageCall(factory, "build", target);
  assert.equal(def, "build");
  assert.match(build.plan, /^New plan\.\n\n## Referenced issues[\s\S]*Undone: it landed as abc/);
  assert.ok(factory.passed.includes(triage.context) && factory.passed.includes(build.plan));

  const plain = issue("I-0051", { plan: "Only this." });
  assert.equal((await stageCall(factory, "build", plain))[1].plan, "Only this.");
  assert.equal((await stageCall(factory, "triage", plain))[1].context, "the backlog");
});

test("issue ids in rendered text are links to the issue", async () => {
  class Node_ {}
  class Text extends Node_ { constructor(text) { super(); this.text = text; } }
  class Element extends Node_ {
    constructor(tag) { super(); this.tag = tag; this.attrs = {}; this.children = []; }
    setAttribute(key, value) { this.attrs[key] = String(value); }
    append(...nodes) { this.children.push(...nodes); }
    addEventListener() {}
    get textContent() { return this.children.map((child) => child.text ?? child.textContent).join(""); }
  }
  globalThis.Node = Node_;
  globalThis.document = { createElement: (tag) => new Element(tag), createTextNode: (text) => new Text(text) };
  const { prose } = await import("../web/lib/format.js");
  const links = (node) => node.children.flatMap((child) => (child instanceof Element ? [...(child.tag === "a" ? [child] : []), ...links(child)] : []));
  const root = prose("I reverted I-0042 and #I-0007, not `I-0001` or XI-0003.");
  assert.deepEqual(links(root).map((link) => [link.attrs.href, link.textContent]), [["#/issue/I-0042", "I-0042"], ["#/issue/I-0007", "#I-0007"]]);
  assert.equal(root.textContent, "I reverted I-0042 and #I-0007, not I-0001 or XI-0003.");
});
