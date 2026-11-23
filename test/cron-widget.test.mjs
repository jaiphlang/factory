// The cron builder: the pure logic in web/lib/cron.js, and the widget's
// controls and raw field, on a small fake DOM (there is no browser here).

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
    this.tag = tag; this.children = []; this.attrs = {}; this.listeners = {}; this.parent = null; this.value = ""; this.className = ""; this.hidden = false; this.checked = false;
  }
  get textContent() { return this.children.map((child) => child.textContent).join(""); }
  get id() { return this.attrs.id ?? ""; }
  append(...nodes) { for (const node of nodes) { node.parent = this; this.children.push(node); } }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  setAttribute(key, value) { this.attrs[key] = String(value); }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  fire(type) { for (const fn of this.listeners[type] ?? []) fn({ type, target: this }); }
  all() { return this.children.flatMap((child) => (child instanceof Element ? [child, ...child.all()] : [])); }
}
globalThis.Node = FakeNode;
globalThis.document = { createElement: (tag) => new Element(tag), createTextNode: (text) => new Text(text) };

const { buildCron, describe, nextRuns, parseModel } = await import("../web/lib/cron.js");
const { cronWidget } = await import("../web/views/cron-widget.js");

const COMMON = ["0 * * * *", "15 * * * *", "30 2 * * *", "0 9 * * 1-5", "0 9 * * 1", "0 9 * * 1,3,5", "0 9 * * 0", "45 23 15 * *"];

test("common crons round-trip through the model", () => {
  for (const text of COMMON) assert.equal(buildCron(parseModel(text)), text, text);
  assert.equal(buildCron(parseModel("0 9 * * 7")), "0 9 * * 0", "7 is Sunday");
  assert.equal(buildCron(parseModel("0 9 * * 0-6")), "0 9 * * *", "every day is daily");
});

test("crons no preset expresses, or that are not crons, have no model", () => {
  for (const text of ["*/5 * * * *", "0 */2 * * *", "0 9 1 * 1", "0 9 * 6 *", "0 9,10 * * *", "60 * * * *", "0 9 * *", "nope", ""]) assert.equal(parseModel(text), null, text);
});

test("a cron is described in plain English", () => {
  assert.equal(describe("0 * * * *"), "Every hour, on the hour");
  assert.equal(describe("30 2 * * *"), "Every day at 02:30");
  assert.equal(describe("0 9 * * 1-5"), "Every weekday at 09:00");
  assert.equal(describe("0 9 * * 1,3"), "Every Monday, Wednesday at 09:00");
  assert.equal(describe("0 4 1 * *"), "On the 1st of every month at 04:00");
  assert.equal(describe("0 4 22 * *"), "On the 22nd of every month at 04:00");
  assert.equal(describe("*/5 * * * *"), "Custom schedule");
  assert.equal(describe("x"), "Not a valid cron");
});

test("the next runs are the following matching minutes", () => {
  const from = new Date(2026, 10, 23, 12, 30);
  assert.deepEqual(nextRuns("0 9 * * 1-5", 3, from).map((at) => [at.getDay(), at.getHours()]), [[2, 9], [3, 9], [4, 9]]);
  assert.deepEqual(nextRuns("*/20 * * * *", 3, from).map((at) => at.getMinutes()), [40, 0, 20]);
  assert.equal(nextRuns("15 4 1 * *", 1, from)[0].getDate(), 1);
  assert.deepEqual(nextRuns("bad", 3, from), []);
});

const find = (widget, id) => widget.node.all().find((node) => node.attrs.id === id);

test("changing the controls rewrites the raw field and reports it", () => {
  const seen = [];
  const widget = cronWidget("30 2 * * *", (value) => seen.push(value));
  assert.equal(widget.value(), "30 2 * * *");
  const time = find(widget, "cron-time");
  assert.equal(time.value, "02:30");
  time.value = "07:05";
  time.fire("change");
  assert.equal(widget.value(), "5 7 * * *");
  widget.preset.value = "weekly";
  widget.preset.fire("change");
  assert.equal(widget.value(), "5 7 * * 1");
  const boxes = widget.node.all().filter((node) => node.attrs["data-day"] !== undefined);
  boxes[3].checked = true;
  boxes[3].fire("change");
  assert.equal(widget.value(), "5 7 * * 1,3");
  widget.preset.value = "weekdays";
  widget.preset.fire("change");
  assert.equal(widget.value(), "5 7 * * 1-5");
  widget.preset.value = "monthly";
  widget.preset.fire("change");
  const dom = find(widget, "cron-dom");
  dom.value = "12";
  dom.fire("change");
  assert.equal(widget.value(), "5 7 12 * *");
  widget.preset.value = "hourly";
  widget.preset.fire("change");
  assert.equal(widget.value(), "5 * * * *");
  assert.equal(seen.at(-1), "5 * * * *");
});

test("typing a cron moves the controls, or shows Custom when no preset fits", () => {
  const widget = cronWidget("0 2 * * *");
  widget.raw.value = "0 9 * * 1-5";
  widget.raw.fire("input");
  assert.equal(widget.preset.value, "weekdays");
  assert.equal(find(widget, "cron-time").value, "09:00");
  widget.raw.value = "*/5 * * * *";
  widget.raw.fire("input");
  assert.equal(widget.preset.value, "custom");
  assert.equal(find(widget, "cron-time").hidden, true);
  assert.match(widget.node.textContent, /Custom schedule\. Next:/);
  assert.equal(widget.value(), "*/5 * * * *", "the raw cron is kept as typed");
});

test("an existing cron the presets cannot express opens in Custom, untouched", () => {
  const widget = cronWidget("0 */6 * * *");
  assert.equal(widget.preset.value, "custom");
  assert.equal(widget.value(), "0 */6 * * *");
  widget.raw.value = "0 *";
  widget.raw.fire("input");
  assert.match(widget.node.textContent, /Not a valid cron/);
});
