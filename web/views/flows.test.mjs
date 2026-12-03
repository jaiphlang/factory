import assert from "node:assert/strict";
import { test } from "node:test";

class FakeNode {}
class Element extends FakeNode {
  constructor(tag) {
    super();
    this.tag = tag;
    this.children = [];
    this.attrs = {};
    this.listeners = {};
    this.className = "";
  }
  append(...nodes) { this.children.push(...nodes); }
  setAttribute(key, value) { this.attrs[key] = String(value); }
  addEventListener(type, fn) { this.listeners[type] = fn; }
}
globalThis.Node = FakeNode;
globalThis.document = {
  createElement: (tag) => new Element(tag),
  createElementNS: (ns, tag) => new Element(tag),
  createTextNode: (text) => ({ text }),
  getElementById: () => null,
};
globalThis.localStorage = { getItem: () => null, setItem() {} };

const { fileTree, openDirs } = await import("./flows.js");

const FLOWS = ".jaiph/factory/flows";
const files = [
  { path: ".jaiph/factory", dir: true },
  { path: ".jaiph/factory/flows", dir: true },
  { path: ".jaiph/factory/flows/factory.jh", editable: true },
  { path: ".jaiph/factory/skills", dir: true },
  { path: ".jaiph/factory/skills/a.md", editable: true },
  { path: ".jaiph/factory/skills/deep", dir: true },
  { path: ".jaiph/factory/skills/deep/b.md", editable: true },
];

const rows = (tree) => tree.children.slice(1).filter((row) => row.className.startsWith("tree-dir") || row.className.startsWith("tree-file"));
const dirs = (tree) => rows(tree).filter((row) => row.attrs.role === "button");
const names = (tree) => rows(tree).map((row) => row.children.map((c) => c.text).join(""));

test("by default only the workflows directory and its ancestors are open", () => {
  const open = openDirs(new Set(), FLOWS, "");
  const tree = fileTree(files, "", open);
  assert.deepEqual(dirs(tree).map((d) => d.attrs["aria-expanded"]), ["true", "true", "false"]);
  assert.ok(names(tree).some((n) => n.endsWith("factory.jh")));
  assert.ok(!names(tree).some((n) => n.endsWith("a.md")));
});

test("clicking or pressing Enter or Space on a directory toggles it", () => {
  const open = openDirs(new Set(), FLOWS, "");
  const toggle = (path) => { if (!open.delete(path)) open.add(path); };
  const skills = () => dirs(fileTree(files, "", open, toggle)).find((d) => d.children[0].text.includes("skills"));
  skills().listeners.click();
  assert.equal(skills().attrs["aria-expanded"], "true");
  skills().listeners.keydown({ key: " ", preventDefault() {} });
  assert.equal(skills().attrs["aria-expanded"], "false");
  skills().listeners.keydown({ key: "Enter", preventDefault() {} });
  assert.equal(skills().attrs["aria-expanded"], "true");
});

test("opening a file expands its directories and keeps what was opened", () => {
  const open = openDirs(new Set(), FLOWS, "");
  open.delete(".jaiph/factory/skills");
  openDirs(open, FLOWS, ".jaiph/factory/skills/deep/b.md");
  const tree = fileTree(files, ".jaiph/factory/skills/deep/b.md", open);
  assert.ok(names(tree).some((n) => n.endsWith("b.md")));
  assert.ok(names(tree).some((n) => n.endsWith("factory.jh")));
});

test("a directory directly under the repository root collapses with its children", () => {
  const flat = [
    { path: "flows", dir: true },
    { path: "flows/factory.jh", editable: true },
    { path: "flows/lib", dir: true },
    { path: "flows/lib/a.jh", editable: true },
  ];
  const open = openDirs(new Set(), "flows", "");
  assert.deepEqual(names(fileTree(flat, "", open)).slice(0, -2), ["▾ flows/", "factory.jh", "▸ lib/"]);
  open.delete("flows");
  assert.deepEqual(names(fileTree(flat, "", open)).slice(0, -2), ["▸ flows/"]);
});

test("a collapsed directory stays collapsed across redraws of the same file", () => {
  const open = openDirs(new Set(), FLOWS, ".jaiph/factory/flows/factory.jh");
  open.delete(".jaiph/factory/flows");
  assert.deepEqual(dirs(fileTree(files, ".jaiph/factory/flows/factory.jh", open)).map((d) => d.attrs["aria-expanded"]), ["true", "false", "false"]);
});
