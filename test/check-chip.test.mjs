// checkChip: passed and failed stay as they were; not_run is a neutral
// "Tests run in Integrate" chip (never the green passed tone).

import assert from "node:assert/strict";
import { test } from "node:test";

class Node_ {}
class Text extends Node_ { constructor(text) { super(); this.text = text; } }
class Element extends Node_ {
  constructor() { super(); this.attrs = {}; this.children = []; this.className = ""; this.title = ""; }
  setAttribute(key, value) { this.attrs[key] = String(value); }
  append(...nodes) { this.children.push(...nodes); }
  addEventListener() {}
  get textContent() { return this.children.map((child) => child.text ?? child.textContent).join(""); }
}
globalThis.Node = Node_;
globalThis.document = { createElement: () => new Element(), createTextNode: (text) => new Text(text) };

const { checkChip } = await import("../web/lib/format.js");
const { NOT_RUN_LABEL } = await import("../server/core/text.mjs");

test("passed and failed chips keep their labels and tones", () => {
  const passed = checkChip({ type: "change" }, "passed");
  assert.equal(passed.textContent, "Check passed");
  assert.match(passed.className, /run-status ok/);
  const failed = checkChip({ type: "change" }, "failed");
  assert.equal(failed.textContent, "Check failed");
  assert.match(failed.className, /\bbad\b/);
});

test("not_run shows Tests run in Integrate with a neutral chip and the selector reason as title", () => {
  const reason = "the full check runs in Integrate (package.json changed)";
  const tag = checkChip({ type: "change", patch: { check: "not_run", check_reason: reason } }, "not_run");
  assert.equal(tag.textContent, NOT_RUN_LABEL);
  assert.equal(tag.textContent, "Tests run in Integrate");
  assert.equal(tag.className, "chip ");
  assert.doesNotMatch(tag.className, /ok|bad|run-status/);
  assert.equal(tag.title, reason);
});

test("not_run without a reason still shows the Integrate label", () => {
  const tag = checkChip({ type: "change", patch: { check: "not_run" } }, "not_run");
  assert.equal(tag.textContent, "Tests run in Integrate");
  assert.equal(tag.title, "");
});
