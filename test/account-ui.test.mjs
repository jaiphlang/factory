// Accounts in the UI: the sign-in screen and the sentence a failed sign-in
// shows, Sign out in the top bar, and the Sign-in panel on Settings.
// Drawn on a small fake DOM.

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

const slots = { view: new Element("main"), toast: new Element("div"), "page-error": new Element("div"), "top-side": new Element("div") };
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
globalThis.location = { hash: "#/", pathname: "/", search: "", origin: "http://127.0.0.1:7433" };
globalThis.history = { replaceState: (state, title, url) => { location.search = url.includes("?") ? url.slice(url.indexOf("?")) : ""; } };


const calls = [];
let session = { accounts: true, user: null, signed_in: false, token: false };
globalThis.confirm = () => true;
globalThis.fetch = async (url, opts = {}) => {
  calls.push(`${opts.method ?? "GET"} ${url}`);
  const json = url === "/api/session" ? session : {};
  return { ok: true, status: 200, text: async () => JSON.stringify(json) };
};

const { renderAccount, accountPanel, signIn } = await import("../web/views/account.js");
const { hooks, view } = await import("../web/lib/state.js");

let tokenForms = 0;
const tokenLogin = () => { tokenForms += 1; };
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const named = (root, tag, text) => root.all().filter((node) => node.tag === tag && node.textContent === text);

test("with accounts on, the sign-in screen offers GitHub and says why the last attempt failed", async () => {
  location.search = "?signin=access";
  await signIn(undefined, tokenLogin);
  const screen = view.querySelector("section.signin");
  assert.ok(screen);
  assert.match(screen.textContent, /This GitHub account has no access to this factory\. Ask an admin to add it\./);
  const link = named(screen, "a", "Sign in with GitHub")[0];
  assert.equal(link.attrs.href, "/api/auth/github/login");
  assert.equal(location.search, "", "the reason leaves the address bar");
  assert.equal(named(screen, "button", "Use the factory token").length, 0, "no token, no token form");
  assert.equal(tokenForms, 0);
  const before = calls.length;
  await signIn(undefined, tokenLogin);
  assert.equal(calls.length, before, "a refresh does not draw it again");
});

test("each failure has its own plain sentence", async () => {
  for (const [code, pattern] of [["denied", /cancelled/], ["state", /expired or was started in another browser/], ["failed", /did not finish/], ["setup", /no GitHub client secret/]]) {
    view.replaceChildren();
    location.search = `?signin=${code}`;
    // The code is read once per page load, so load the module again.
    const fresh = await import(`../web/views/account.js?${code}`);
    await fresh.signIn(undefined, tokenLogin);
    assert.match(view.querySelector("section.signin").textContent, pattern, code);
  }
});

test("a factory with a token offers it as the other way in", async () => {
  view.replaceChildren();
  session = { accounts: true, user: null, signed_in: false, token: true };
  const fresh = await import("../web/views/account.js?token");
  await fresh.signIn("Sign in again.", tokenLogin);
  named(view.querySelector("section.signin"), "button", "Use the factory token")[0].click();
  assert.equal(tokenForms, 1);
  await fresh.signIn(undefined, tokenLogin);
  assert.equal(tokenForms, 2, "the token form stays");
});

test("with accounts off, the token form is the sign-in", async () => {
  view.replaceChildren();
  session = { accounts: false };
  const fresh = await import("../web/views/account.js?off");
  tokenForms = 0;
  await fresh.signIn(undefined, tokenLogin);
  assert.equal(tokenForms, 1);
  assert.equal(view.querySelector("section.signin"), null);
  renderAccount({ accounts: { enabled: false } });
  assert.equal(slots["top-side"].children.length, 0, "no sign-out without accounts");
  assert.equal(accountPanel({ accounts: { enabled: false } }), null);
});

test("the top bar shows who is signed in with Sign out, which ends the session and opens sign-in", async () => {
  slots["top-side"].replaceChildren();
  renderAccount({ accounts: { enabled: true, user: { login: "octocat", role: "approver" } } });
  assert.match(slots["top-side"].textContent, /octocat · approver/);
  let login = 0;
  hooks.login = () => { login += 1; };
  calls.length = 0;
  named(slots["top-side"], "button", "Sign out")[0].click();
  await flush();
  assert.deepEqual(calls, ["POST /api/logout"]);
  assert.equal(login, 1);
});

test("Settings shows the exact callback URL, and End all only to an admin", () => {
  const base = { enabled: true, callback_url: "", callback_path: "/api/auth/github/callback", scope: "read:user", secret_set: true, sessions: 2 };
  const local = accountPanel({ accounts: { ...base, user: { login: "a", role: "admin" } } });
  assert.match(local.textContent, /http:\/\/127\.0\.0\.1:7433\/api\/auth\/github\/callback/);
  assert.match(local.textContent, /read:user/);
  assert.equal(named(local, "button", "End all").length, 1);
  const served = accountPanel({ accounts: { ...base, callback_url: "https://factory.example.com/api/auth/github/callback", secret_set: false, user: { login: "b", role: "approver" } } });
  assert.match(served.textContent, /https:\/\/factory\.example\.com\/api\/auth\/github\/callback/);
  assert.match(served.textContent, /missing/);
  assert.equal(named(served, "button", "End all").length, 0);
});
