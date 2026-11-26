// The Factories tab: the nested list, the stage pills, Start and Stop on this
// factory's own children only, and Open in a new tab. Drawn on a small fake
// DOM (there is no browser in the test suite).

import assert from "node:assert/strict";
import { test } from "node:test";

class FakeNode {}
class Text extends FakeNode {
  constructor(text) { super(); this.text = text; }
  get textContent() { return this.text; }
}
class Element extends FakeNode {
  constructor(tag) {
    super();
    this.tag = tag; this.children = []; this.attrs = {}; this.listeners = {}; this.className = ""; this.disabled = false;
  }
  get textContent() { return this.children.map((child) => child.textContent).join(""); }
  set textContent(text) { this.children = [new Text(text)]; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = [...nodes]; }
  setAttribute(key, value) {
    this.attrs[key] = String(value);
    if (key === "disabled") this.disabled = true;
  }
  removeAttribute(key) { delete this.attrs[key]; }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  click() { for (const fn of this.listeners.click ?? []) fn({ type: "click" }); }
  all() { return this.children.flatMap((child) => (child instanceof Element ? [child, ...child.all()] : [])); }
  querySelectorAll() { return []; }
}

const slots = { view: new Element("main"), toast: new Element("div"), "page-error": new Element("div") };
globalThis.Node = FakeNode;
globalThis.document = {
  createElement: (tag) => new Element(tag),
  createTextNode: (text) => new Text(text),
  getElementById: (id) => slots[id] ?? null,
};
globalThis.window = { scrollY: 0, scrollTo() {} };

const status = {
  paused: false, setup: [], children: [{ id: "web" }, { id: "gone" }],
  usage: { state: "ok", last: {} }, budget: { exhausted: false }, clone: {}, last_error: null,
};
const node = (fields) => ({ name: "", instance: "", id: "", url: "", stage: "idle", working: false, detail: "", reachable: true, error: "", children: [], ...fields });
const tree = node({
  name: "top", instance: "top-1", url: "http://top.test",
  children: [node({
    name: "middle", instance: "me", id: "middle", url: "http://middle.test", stage: "review", working: false,
    children: [
      node({ name: "web-project", instance: "w-1", id: "web", url: "http://web.test", stage: "build", working: true, detail: "1 building",
        children: [node({ name: "deep", instance: "d-1", id: "deep", url: "http://deep.test", stage: "plan" })] }),
      node({ name: "gone", id: "gone", url: "http://gone.test", stage: "stopped", reachable: false, error: "cannot reach child \"gone\"" }),
    ],
  })],
});

const posted = [];
const bodies = [];
const needs = {
  children: [
    { path: "web", id: "web", name: "web-project", reachable: true, error: "", issues: [
      { id: "I-0007", title: "Fix login", state: "review", summary: "", priority: "high", error: "", updated_at: "", token: "secret-token-value" },
    ] },
    { path: "gone", id: "gone", name: "gone", reachable: false, error: "cannot reach child \"gone\"" },
  ],
};
let refuse = false;
globalThis.fetch = async (url, opts = {}) => {
  if (opts.method === "POST") {
    posted.push(url);
    bodies.push(opts.body);
    if (refuse) return { ok: false, status: 409, text: async () => JSON.stringify({ error: "could not stop child \"web\": child \"web\" refused its token" }) };
    return { ok: true, status: 200, text: async () => JSON.stringify({ child: {} }) };
  }
  const body = url === "/api/factories" ? { tree, instance: "me" } : url === "/api/needs" ? needs : status;
  return { ok: true, status: 200, text: async () => JSON.stringify(body) };
};

const { factoriesView } = await import("../web/views/factories.js");
const { forgetSignature, hooks, view } = await import("../web/lib/state.js");
hooks.refresh = async () => {};
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

async function rows() {
  forgetSignature();
  await factoriesView();
  return view.all().filter((element) => element.className.startsWith("factory-row")).map((row) => ({
    row,
    name: row.children[0].textContent,
    text: row.textContent,
    pill: row.all().find((element) => element.className.startsWith("chip")),
    button: row.all().find((element) => element.tag === "button"),
    open: row.all().find((element) => element.tag === "a"),
  }));
}

test("the tab lists the tree from the top parent to the deepest child, with a stage per factory", async () => {
  const list = await rows();
  assert.deepEqual(list.map((entry) => entry.name), ["top", "middle", "web-project", "deep", "gone"]);
  assert.deepEqual(list.map((entry) => entry.pill.textContent), ["Idle", "Review", "Build", "Plan", "Stopped"]);
  assert.equal(list[2].pill.className, "chip run");
  assert.equal(list[2].pill.title, "1 building");
  assert.equal(list[1].pill.className, "chip you");
  assert.equal(list[4].pill.className, "chip ");
  const current = list[1];
  assert.equal(current.row.attrs["aria-current"], "true");
  assert.match(current.text, /this factory/);
  assert.equal(current.open, undefined, "this factory is already open");
  assert.match(list[4].text, /not reachable/);
  // Each level is a list inside the row above it.
  const nested = view.all().filter((element) => element.tag === "ul").length;
  assert.equal(nested, 4);
});

test("Start and Stop are on this factory's own children only, and only when they can work", async () => {
  const [top, , web, deep, gone] = await rows();
  assert.equal(top.button, undefined);
  assert.equal(deep.button, undefined);
  assert.equal(web.button.textContent, "Stop");
  assert.equal(web.button.disabled, false);
  assert.equal(gone.button.textContent, "Start");
  assert.equal(gone.button.disabled, true);
  assert.equal(gone.button.attrs.title, "Not reachable");
});

test("Open opens the factory's own address in a new tab", async () => {
  const [top, , web, deep] = await rows();
  for (const [entry, url] of [[top, "http://top.test"], [web, "http://web.test"], [deep, "http://deep.test"]]) {
    assert.equal(entry.open.attrs.href, url);
    assert.equal(entry.open.attrs.target, "_blank");
    assert.equal(entry.open.attrs.rel, "noopener noreferrer");
  }
});

test("Stop calls the child's endpoint and says how it went", async () => {
  const web = (await rows())[2];
  web.button.click();
  await flush();
  assert.deepEqual(posted, ["/api/factories/web/stop"]);
  assert.equal(slots.toast.textContent, "Stopped web");

  refuse = true;
  const again = (await rows())[2];
  again.button.click();
  await flush();
  assert.match(slots["page-error"].textContent, /could not stop child "web": child "web" refused its token/);
  assert.equal(again.button.disabled, false, "the button can be tried again");
  refuse = false;
});

test("child factories are listed, added and removed on the tab, and never in Settings", async () => {
  await rows();
  const text = view.textContent;
  assert.match(text, /experimental/);
  assert.match(text, /Child factories/);
  assert.ok(view.all().some((element) => element.tag === "form" && element.all().some((field) => field.attrs.name === "child_url")));
  const { readFile } = await import("node:fs/promises");
  const settings = await readFile(new URL("../web/views/settings.js", import.meta.url), "utf8");
  assert.doesNotMatch(settings, /child_url|Child factories/);
});

test("a child's review is listed and Approve posts the action, and a dead child is not an empty list", async () => {
  forgetSignature();
  await factoriesView();
  const panel = view.all().find((element) => element.tag === "section" && element.textContent.includes("Waiting on children"));
  assert.match(panel.textContent, /Fix login/);
  assert.match(panel.textContent, /I-0007/);
  assert.match(panel.textContent, /not reachable/);
  assert.doesNotMatch(panel.textContent, /secret-token-value/);
  assert.doesNotMatch(panel.textContent, /Nothing is waiting|No issues/);
  const approve = panel.all().find((element) => element.tag === "button" && element.textContent === "Approve");
  const before = posted.length;
  approve.click();
  await flush();
  assert.equal(posted.at(-1), "/api/children/web/issues/I-0007/action");
  assert.equal(posted.length, before + 1);
  assert.deepEqual(JSON.parse(bodies.at(-1)), { action: "approve" });
  assert.equal(slots.toast.textContent, "Approved");
});
