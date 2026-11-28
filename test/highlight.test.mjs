// The diff highlighter, run on a small fake DOM (there is no browser in the test suite).

import assert from "node:assert/strict";
import { test } from "node:test";

class FakeNode {}
class Text extends FakeNode {
  constructor(text) { super(); this.text = text; }
  get textContent() { return this.text; }
}
class Element extends FakeNode {
  constructor(tag) { super(); this.tag = tag; this.children = []; this.className = ""; }
  get textContent() { return this.children.map((child) => child.textContent).join(""); }
  set textContent(text) { this.children = [new Text(text)]; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  setAttribute() {}
  addEventListener() {}
}
globalThis.Node = FakeNode;
globalThis.document = { createElement: (tag) => new Element(tag), createTextNode: (text) => new Text(text) };

const { highlight } = await import("../web/lib/highlight.js");
const { diffView } = await import("../web/lib/format.js");

const classes = (nodes) => nodes.filter((node) => node.className).map((node) => [node.className, node.textContent]);

test("js keywords, strings, numbers and comments get token classes", () => {
  assert.deepEqual(classes(highlight("const a = 'x'; // note", "a.mjs")), [
    ["tok-kw", "const"], ["tok-str", "'x'"], ["tok-com", "// note"],
  ]);
  assert.deepEqual(classes(highlight("return 42", "a.js")), [["tok-kw", "return"], ["tok-num", "42"]]);
});

test("json keys are strings and literals are keywords", () => {
  assert.deepEqual(classes(highlight('{"a": true, "n": 1}', "a.json")), [
    ["tok-str", '"a"'], ["tok-kw", "true"], ["tok-str", '"n"'], ["tok-num", "1"],
  ]);
});

test("an unknown extension is plain text", () => {
  assert.deepEqual(highlight("const a = 1", "a.xyz"), ["const a = 1"]);
  assert.deepEqual(highlight("const a = 1", "Makefile"), ["const a = 1"]);
});

test("markup-looking text stays text", () => {
  const nodes = highlight("<script>alert(1)</script>", "a.html");
  assert.ok(nodes.every((node) => typeof node === "string" || node.tag === "span"));
  assert.equal(nodes.map((node) => typeof node === "string" ? node : node.textContent).join(""), "<script>alert(1)</script>");
});

test("diff rows keep their marker and their add/del class", () => {
  const patch = "diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1,2 +1,2 @@\n-let a\n+const a = 1\n ok\n";
  const root = diffView(patch);
  const body = root.children[0].children[1].children[1];
  const [hunk, del, add] = body.children;
  assert.equal(hunk.className, "hunk");
  assert.equal(hunk.textContent, "@@ -1,2 +1,2 @@");
  assert.equal(del.className, "del");
  assert.equal(del.textContent, "-let a");
  assert.equal(add.className, "add");
  assert.equal(add.textContent, "+const a = 1");
  assert.equal(add.children[1].className, "tok-kw");
});
