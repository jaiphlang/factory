// The token in the UI: the banner when no token guards the factory, Set a
// token and the sign-in it asks for, the login form, and the login link
// that signs in from the fragment. Drawn on a small fake DOM.

import assert from "node:assert/strict";
import { test } from "node:test";

class Text {
  constructor(text) { this.text = text; this.parent = null; }
  get textContent() { return this.text; }
}
class Element {
  constructor(tag) { this.tag = tag; this.children = []; this.attrs = {}; this.listeners = {}; this.parent = null; this.value = ""; this.className = ""; this.style = {}; }
  get classList() { return { contains: (name) => this.className.split(/\s+/).includes(name), add() {}, remove() {} }; }
  get textContent() { return this.children.map((child) => child.textContent).join(""); }
  set textContent(text) { this.children = []; this.append(new Text(text)); }
  get nextElementSibling() {
    const list = this.parent?.children.filter((child) => child instanceof Element) ?? [];
    return list[list.indexOf(this) + 1] ?? null;
  }
  get token() { return this.all().find((node) => node.attrs.name === "token"); }
  append(...nodes) { for (const node of nodes) { node.parent = this; this.children.push(node); } }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  after(node) { node.parent = this.parent; this.parent.children.splice(this.parent.children.indexOf(this) + 1, 0, node); }
  remove() { this.parent.children.splice(this.parent.children.indexOf(this), 1); }
  setAttribute(key, value) { this.attrs[key] = String(value); }
  getAttribute(key) { return this.attrs[key] ?? null; }
  removeAttribute(key) { delete this.attrs[key]; }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  dispatchEvent(event) { for (const fn of this.listeners[event.type] ?? []) fn(event); }
  click() { this.dispatchEvent({ type: "click" }); }
  all() { return this.children.flatMap((child) => (child instanceof Element ? [child, ...child.all()] : [])); }
  matches(selector) {
    const [tag, cls] = selector.split(".");
    return this.tag === tag && (!cls || this.classList.contains(cls));
  }
  querySelector(selector) { return this.all().find((node) => node.matches(selector)) ?? null; }
}

const slots = { view: new Element("main"), toast: new Element("div"), "page-error": new Element("div") };
globalThis.Node = Element;
globalThis.document = {
  documentElement: new Element("html"),
  createElement: (tag) => new Element(tag),
  createElementNS: (ns, tag) => new Element(tag),
  createTextNode: (text) => new Text(text),
  getElementById: (id) => slots[id] ?? null,
};
globalThis.window = { scrollY: 0, scrollTo() {} };
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.location = { hash: "#/", pathname: "/", search: "" };
globalThis.history = { replaceState: (state, title, url) => { location.hash = url.includes("#") ? url.slice(url.indexOf("#")) : ""; } };

const TOKEN = "s3cret_TOKEN-value";
const posts = [];
let answers = {};
globalThis.fetch = async (url, opts = {}) => {
  const body = opts.body ? JSON.parse(opts.body) : undefined;
  posts.push({ url, body, hash: location.hash });
  const [status, json] = answers[url]?.(body) ?? [200, {}];
  return { ok: status < 400, status, text: async () => JSON.stringify(json) };
};

const { banners, loginFromLink, showLogin } = await import("../web/views/chrome.js");
const { hooks, ui, view } = await import("../web/lib/state.js");
const { h } = await import("../web/lib/dom.js");

let refreshed = 0;
hooks.refresh = async () => { refreshed += 1; };
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const quiet = { paused: false, setup: [], usage: { state: "ok" }, budget: {}, clone: {}, worker: { problems: [] }, missing_defs: [], last_error: null };
const bannerFor = (mode) => {
  ui.status = { ...quiet, auth_mode: mode };
  return h("div", {}, banners());
};
const buttons = (root, name) => root.all().filter((node) => node.tag === "button" && node.textContent === name);

test("a factory with a token shows no token banner", () => {
  for (const mode of ["env", "stored"]) assert.doesNotMatch(bannerFor(mode).textContent, /No token guards/);
});

test("FACTORY_TOKEN=off shows a banner with no action", () => {
  const wrap = bannerFor("off");
  assert.match(wrap.textContent, /No token guards this factory \(FACTORY_TOKEN=off\)/);
  assert.equal(wrap.all().filter((node) => node.tag === "button").length, 0);
});

test("an install with no token gets Set a token, which asks to sign in again", async () => {
  const wrap = bannerFor("none");
  assert.match(wrap.textContent, /No token guards this factory: any program on this machine can use it/);
  answers = { "/api/token": () => [200, { file: "/repo/.jaiph/factory/state/token" }] };
  posts.length = 0;
  buttons(wrap, "Set a token")[0].click();
  await flush();
  assert.deepEqual(posts.map((post) => post.url), ["/api/token"]);
  const form = view.querySelector("form.login");
  assert.ok(form, "the login form is shown");
  assert.match(form.textContent, /Token set\. Sign in again with the link in the factory's log, or the token in \/repo\/\.jaiph\/factory\/state\/token\./);
  assert.ok(!view.textContent.includes(TOKEN));
});

test("the login form keeps what is typed across refreshes and says when the token is wrong", async () => {
  view.replaceChildren();
  showLogin();
  const form = view.querySelector("form.login");
  assert.match(form.textContent, /Open the login link the factory printed/);
  form.token.value = "nope";
  showLogin();
  assert.equal(view.querySelector("form.login"), form, "a refresh does not redraw it");
  assert.equal(form.token.value, "nope");

  answers = { "/api/login": (body) => (body.token === TOKEN ? [200, { ok: true }] : [401, { error: "wrong token" }]) };
  form.dispatchEvent({ type: "submit", target: form, preventDefault() {} });
  await flush();
  assert.equal(form.token.getAttribute("aria-invalid"), "true");
  assert.match(form.token.nextElementSibling.textContent, /That is not this factory's token/);

  refreshed = 0;
  form.token.value = TOKEN;
  form.dispatchEvent({ type: "submit", target: form, preventDefault() {} });
  await flush();
  assert.equal(refreshed, 1, "signed in, the page loads");
});

test("a login link signs in from the fragment and leaves the address bar first", async () => {
  answers = { "/api/login": (body) => (body.token === TOKEN ? [200, { ok: true }] : [401, { error: "wrong token" }]) };
  posts.length = 0;
  location.hash = `#token=${TOKEN}`;
  await loginFromLink();
  assert.deepEqual(posts, [{ url: "/api/login", body: { token: TOKEN }, hash: "" }], "the token left the address bar before the request");

  view.replaceChildren();
  location.hash = "#token=stale";
  await loginFromLink();
  assert.equal(location.hash, "");
  assert.match(view.querySelector("form.login").textContent, /The login link's token is not this factory's/);

  posts.length = 0;
  location.hash = "#/issues";
  await loginFromLink();
  assert.equal(posts.length, 0, "an ordinary page link is left alone");
  assert.equal(location.hash, "#/issues");
});
