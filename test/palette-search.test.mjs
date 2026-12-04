// The palette's issue search: typed text goes to GET /api/search on the real
// HTTP handler and ledger; commands are still filtered in the browser.
// Drawn on a small fake DOM (there is no browser in the test suite).

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { createHandler } from "../server/http/index.mjs";
import { Store } from "../server/ledger/index.mjs";

class FakeNode {}
class Text extends FakeNode {
  constructor(text) { super(); this.text = text; }
  get textContent() { return this.text; }
}
class Element extends FakeNode {
  constructor(tag) { super(); this.tag = tag; this.children = []; this.attrs = {}; this.listeners = {}; this.parent = null; this.value = ""; this.className = ""; }
  get classList() { return { add: () => {} }; }
  get firstChild() { return this.children[0] ?? null; }
  get textContent() { return this.children.map((child) => child.textContent).join(""); }
  append(...nodes) { for (const node of nodes) { node.parent = this; this.children.push(node); } }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  remove() { this.parent.children = this.parent.children.filter((child) => child !== this); }
  setAttribute(key, value) { this.attrs[key] = String(value); }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  dispatch(type, extra = {}) { const event = { type, target: this, preventDefault() {}, ...extra }; return (this.listeners[type] ?? []).map((fn) => fn(event)); }
  focus() {}
  all() { return this.children.flatMap((child) => (child instanceof Element ? [child, ...child.all()] : [])); }
}

globalThis.Node = FakeNode;
globalThis.document = {
  body: new Element("body"),
  createElement: (tag) => new Element(tag),
  createTextNode: (text) => new Text(text),
  getElementById: () => null,
  activeElement: null,
};
globalThis.location = { hash: "#/" };

const dir = mkdtempSync(join(tmpdir(), "palette-search-"));
const store = new Store(dir);
const config = { host: "127.0.0.1", port: 0, publicHosts: [], token: "" };
const server = createServer(createHandler({ config, store }, { webDir: dir }));
const searches = [];
let failSearch = false;
const realFetch = globalThis.fetch;
globalThis.fetch = async (path, options) => {
  searches.push(decodeURIComponent(path.replace(/^\/api\/search\?q=/, "")));
  if (failSearch) return { ok: false, status: 500, text: async () => JSON.stringify({ error: "the ledger is unreadable" }) };
  const response = await realFetch(`http://127.0.0.1:${config.port}${path}`, options);
  return { ok: response.ok, status: response.status, text: () => response.text() };
};

const { openPalette, openCheatSheet, closeDialog } = await import("../web/views/palette.js");
const { ui } = await import("../web/lib/state.js");

const ran = [];
const commands = [
  { id: "palette", label: "Open command palette", keys: "mod+k", run: () => {} },
  { id: "go-issues", label: "Go to Issues", keys: ["g", "i"], run: () => ran.push("go-issues") },
  { id: "go-runs", label: "Go to Runs", keys: ["g", "r"], run: () => ran.push("go-runs") },
  { id: "grammar", label: "Check grammar", keys: ["g", "g"], run: () => ran.push("grammar") },
];
const settle = () => new Promise((resolve) => setTimeout(resolve, 400));
const palette = () => document.body.children.at(-1);
const input = () => palette().all().find((node) => node.tag === "input");
const rows = () => palette().all().filter((node) => node.tag === "li").map((li) => li.textContent);
const type = (text) => { input().value = text; input().dispatch("input"); };
const press = (key) => Promise.all(input().dispatch("keydown", { key }));

before(async () => {
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  config.port = server.address().port;
  await store.createIssue({ title: "Fix the flaky retry test", body: "Fails one run in ten." });
  await store.createIssue({ title: "Speed up startup", body: "Loading is slow.\nThe tokenizer in the parser allocates per line." });
  await store.createIssue({ title: "Grammar of error messages", body: "Short sentences." });
  ui.status = { needs_you: [{ id: "I-0001", title: "Fix the flaky retry test" }] };
});

after(() => {
  closeDialog();
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

test("an empty query is today's palette and asks the server nothing", async () => {
  openPalette(commands);
  await settle();
  assert.deepEqual(rows(), ["> Go to Issuesg i", "> Go to Runsg r", "> Check grammarg g", "I-0001 Fix the flaky retry testissue"]);
  assert.deepEqual(searches, []);
  closeDialog();
});

test("a word only in an issue's request finds it, with a snippet, and Enter opens it", async () => {
  openPalette(commands);
  type("tokenizer");
  assert.deepEqual(rows(), ["Searching…"]);
  await settle();
  assert.deepEqual(searches, ["tokenizer"]);
  assert.deepEqual(rows(), ["I-0002 Speed up startupLoading is slow. The tokenizer in the parser allocates per line.issue"]);
  await press("Enter");
  assert.equal(location.hash, "#/issue/I-0002");
  assert.equal(document.body.children.length, 0, "the palette closed");
});

test("Enter before the search has answered waits for it", async () => {
  openPalette(commands);
  type("allocates");
  await press("Enter");
  assert.equal(location.hash, "#/issue/I-0002");
});

test("commands and title matches rank first, by the same fuzzy match; body-only matches follow", async () => {
  location.hash = "#/";
  await store.createIssue({ title: "Go live checklist", body: "Ask about the grammar first." });
  openPalette(commands);
  type("grammar");
  await settle();
  assert.deepEqual(rows().map((row, at) => row.slice(0, at ? 13 : 15)), ["> Check grammar", "I-0003 Gramma", "I-0004 Go liv"]);
  assert.match(rows()[2], /Ask about the grammar first/);
  assert.doesNotMatch(rows()[1], /Short sentences/, "a title match has no snippet");
  type("gti");
  await settle();
  assert.equal(rows()[0], "> Go to Issuesg i");
  await press("Enter");
  assert.deepEqual(ran, ["go-issues"]);
});

test("a partial word finds nothing outside titles", async () => {
  openPalette(commands);
  type("tokeniz");
  await settle();
  assert.deepEqual(rows(), ["No match"]);
  closeDialog();
});

test("a failed search says so and keeps the commands", async () => {
  failSearch = true;
  openPalette(commands);
  type("go");
  await settle();
  assert.deepEqual(rows().sort(), ["> Go to Issuesg i", "> Go to Runsg r", "Issue search failed: the ledger is unreadable"]);
  failSearch = false;
  closeDialog();
});

test("weak title matches leave rows for an issue that matches in its text", async () => {
  // Each title holds the letters of "parser" in order, far apart.
  for (let n = 0; n < 9; n++) await store.createIssue({ title: `Put a red arrow beside the error ${n}`, body: "Nothing else." });
  openPalette([...commands, { id: "parser-docs", label: "Open parser docs", keys: ["g", "p"], run: () => {} }]);
  type("parser");
  await settle();
  assert.equal(rows().length, 8);
  assert.equal(rows()[0], "> Open parser docsg p");
  assert.match(rows().at(-1), /^I-0002 Speed up startup.*The tokenizer in the parser/);
  closeDialog();
});

test("commands lead and leave at least three rows for issues", async () => {
  const many = Array.from({ length: 10 }, (_, n) => ({ id: `cmd-${n}`, label: `Zed command ${n}`, run: () => {} }));
  openPalette([...commands, ...many]);
  type("zed");
  await settle();
  assert.equal(rows().length, 8);
  assert.ok(rows().every((row) => row.startsWith("> ")), "no issue matches, so only commands");
  closeDialog();
  openPalette([...commands, ...many]);
  type("er");
  await settle();
  const shownRows = rows();
  const firstIssue = shownRows.findIndex((row) => row.startsWith("I-"));
  assert.ok(firstIssue >= 0 && shownRows.length - firstIssue >= 3, "three issue rows kept");
  assert.ok(shownRows.slice(0, firstIssue).every((row) => row.startsWith("> ")));
  assert.ok(shownRows.slice(firstIssue).every((row) => !row.startsWith("> ")));
  closeDialog();
});

test("the cheat-sheet lists Esc for Cancel from the real registry", async () => {
  const { buildCommands } = await import("../web/views/commands.js");
  const real = buildCommands();
  assert.deepEqual(real.find((command) => command.id === "cancel").keys, "Escape");
});

test("the cheat-sheet lists only commands whose when is true", () => {
  openCheatSheet([
    { id: "search", label: "Search", keys: "/", run: () => {} },
    { id: "approve", label: "Approve", keys: ["a", "a"], when: () => false, run: () => {} },
    { id: "cancel", label: "Cancel", keys: "Escape", when: () => true, run: () => {} },
  ]);
  const rows = palette().all().filter((node) => node.tag === "li");
  assert.deepEqual(rows.map((li) => li.children[0].textContent), ["Search", "Cancel"]);
  assert.equal(rows[1].children[1].textContent, "Esc");
  closeDialog();
});
