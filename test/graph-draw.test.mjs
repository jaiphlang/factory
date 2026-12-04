// drawGraph on a cache miss: the miss is rethrown so the network draw can
// follow, and its path is never shown; a real failure still shows its message.

import assert from "node:assert/strict";
import { test } from "node:test";

class FakeNode {}
class Text extends FakeNode {
  constructor(text) { super(); this.text = text; }
  get textContent() { return this.text; }
}
class Element extends FakeNode {
  constructor(tag) { super(); this.tag = tag; this.children = []; this.attrs = {}; }
  get textContent() { return this.children.map((child) => child.textContent).join(""); }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  setAttribute(key, value) { this.attrs[key] = String(value); }
  addEventListener() {}
}
globalThis.Node = FakeNode;
const doc = { createElement: (tag) => new Element(tag), createTextNode: (text) => new Text(text), getElementById: () => new Element("div") };
globalThis.document = doc;

const { fromCache } = await import("../web/lib/api.js");
const { NotCached } = await import("../web/lib/api.js");
const { drawGraph } = await import("../web/lib/graph.js");

const query = { source: "flows/triage.jh", def: "main", depth: "3" };

test("a cache miss is rethrown and its path is not drawn", async () => {
  const holder = new Element("div");
  holder.append(new Text("Drawing…"));
  await assert.rejects(fromCache(() => drawGraph(holder, query, null)), NotCached);
  assert.equal(holder.textContent, "Drawing…");
});

test("a failed graph request shows its message", async () => {
  const holder = new Element("div");
  globalThis.fetch = async () => ({ ok: false, status: 500, statusText: "Server Error", json: async () => ({ error: "graph broke" }), text: async () => "graph broke" });
  await drawGraph(holder, query, null);
  assert.match(holder.textContent, /\S/);
  assert.doesNotMatch(holder.textContent, /^Drawing/);
});

test("after a missed strict pass, forgetting the signature lets the network pass paint", async () => {
  const view = new Element("div");
  view.querySelectorAll = () => [];
  doc.getElementById = () => view;
  globalThis.window = { scrollY: 0, scrollTo() {} };
  const state = await import(`../web/lib/state.js?fresh`);
  let builds = 0;
  const build = () => { builds += 1; return null; };
  state.paint("flows", build);
  state.paint("flows", build);
  assert.equal(builds, 1);
  state.forgetSignature();
  state.paint("flows", build);
  assert.equal(builds, 2);
});
