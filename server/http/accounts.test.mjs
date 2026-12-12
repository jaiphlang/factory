// Accounts end to end over HTTP, with GitHub mocked: sign-in, the cookie,
// roles per route, a role taken away, sign-out, and a factory with only a token.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { normalizeAccounts } from "../workspace/index.mjs";
import { createAccounts } from "./accounts.mjs";
import { createHandler } from "./index.mjs";
import { githubProvider } from "./github-login.mjs";

const dir = mkdtempSync(join(tmpdir(), "accounts-"));
const calls = [];
const factory = {
  baseBranch: "main",
  paused: false,
  setPaused(value) { calls.push(["pause", value]); },
  act: async (id, action) => { calls.push(["act", id, action]); },
  askAssistant: async () => { calls.push(["ask"]); return { id: "a1" }; },
  updateSettings: async () => { calls.push(["settings"]); },
  waitReason: () => null,
  children: () => [],
  policy: {},
  check: "",
};
const store = { getIssue: (id) => ({ id, state: "review" }), createIssue: (fields) => ({ id: "I-1", ...fields }), listIssues: () => [] };

// What GitHub says: token → login, and the teams each login is in.
const github = { logins: {}, teams: {}, down: false, denied: false };
const mockFetch = async (url, options = {}) => {
  const target = new URL(url);
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
  if (github.down) throw new Error("offline");
  if (target.pathname === "/login/oauth/access_token") {
    const { code, client_secret: secret } = JSON.parse(options.body);
    return secret === "shh" && github.logins[code] ? json({ access_token: `t-${github.logins[code]}` }) : json({ error: "bad_verification_code" });
  }
  const credential = /^Bearer t-(.+)$/.exec(options.headers?.authorization ?? "")?.[1];
  if (target.pathname === "/user") return credential ? json({ login: credential }) : json({}, 401);
  if (target.pathname === "/user/teams") {
    if (github.denied) return json({}, 401);
    return json((github.teams[credential] ?? []).map((team) => ({ slug: team.split("/")[1], organization: { login: team.split("/")[0] } })));
  }
  return json({}, 404);
};

const config = {
  host: "127.0.0.1", port: 0, publicHosts: [], token: "", flowsToken: "flows-token", stateDir: dir, env: { FACTORY_GITHUB_CLIENT_SECRET: "shh" },
  accounts: normalizeAccounts({
    github: { client_id: "cid" },
    users: { "viewer": "viewer", "Approver": "approver", "admin": "admin" },
    teams: { "acme/reviewers": "approver", "acme/ops": "admin" },
  }),
};
const baseAccounts = config.accounts;
const context = { config, store, factory, runs: {}, repo: {}, identityProvider: githubProvider({ clientId: "cid", clientSecret: "shh", fetchImpl: mockFetch, apiBase: "https://api.github.test", webBase: "https://github.test" }) };
const server = createServer(createHandler(context, { webDir: dir }));
let base = "";

before(async () => {
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  config.port = server.address().port;
  base = `http://127.0.0.1:${config.port}`;
});
after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

// fetch cannot set Host; this can.
const raw = (path, headers) => new Promise((done, fail) => {
  const req = httpRequest({ host: "127.0.0.1", port: config.port, path, headers }, (response) => {
    response.resume();
    response.on("end", () => done({ status: response.statusCode, location: response.headers.location ?? null }));
  });
  req.on("error", fail);
  req.end();
});

const cookiesOf = (response) => Object.fromEntries(response.headers.getSetCookie().map((line) => line.split(";")[0].split("=")));
const jar = (cookies) => Object.entries(cookies).filter(([, value]) => value).map(([name, value]) => `${name}=${value}`).join("; ");

// Signs in as `code` ("code-admin" is GitHub's code for that person); returns the cookie header.
async function signIn(code, { headers = {} } = {}) {
  const start = await fetch(`${base}/api/auth/github/login`, { redirect: "manual", headers });
  const state = new URL(start.headers.get("location")).searchParams.get("state");
  const cookie = jar(cookiesOf(start));
  const done = await fetch(`${base}/api/auth/github/callback?code=${code}&state=${state}`, { redirect: "manual", headers: { cookie, ...headers } });
  return { start, done, state, cookie: jar(cookiesOf(done)) };
}

const api = (cookie, method, path, body, extra = {}) => fetch(`${base}/api${path}`, {
  method,
  headers: { cookie, ...(body ? { "content-type": "application/json" } : {}), ...extra },
  ...(body ? { body: JSON.stringify(body) } : {}),
});

test("a mocked GitHub login makes a session whose cookie is HttpOnly and SameSite=Lax, and not Secure over plain http", async () => {
  github.logins = { "code-viewer": "viewer", "code-approver": "approver", "code-admin": "admin", "code-stranger": "stranger" };
  const login = await signIn("code-viewer");
  const authorize = new URL(login.start.headers.get("location"));
  assert.equal(authorize.origin, "https://github.test");
  assert.equal(authorize.searchParams.get("client_id"), "cid");
  assert.equal(authorize.searchParams.get("scope"), "read:user read:org", "teams are mapped, so read:org");
  assert.equal(authorize.searchParams.get("redirect_uri"), `${base}/api/auth/github/callback`);
  assert.equal(login.done.status, 302);
  assert.equal(login.done.headers.get("location"), "/");
  const session = login.done.headers.getSetCookie().find((line) => /^factory_session_\d+=/.test(line));
  assert.match(session, /; HttpOnly/);
  assert.match(session, /; SameSite=Lax/);
  assert.doesNotMatch(session, /Secure/);
  const who = await (await api(login.cookie, "GET", "/session")).json();
  assert.deepEqual(who, { accounts: true, user: { login: "viewer", role: "viewer" }, signed_in: true, token: false });
  assert.equal(JSON.stringify(who).includes("t-viewer"), false, "no credential in the answer");
});

test("the cookie is Secure over https from a trusted proxy, and only then", async () => {
  github.logins = { "code-viewer": "viewer" };
  const forwarded = { "x-forwarded-proto": "https" };
  const untrusted = await signIn("code-viewer", { headers: forwarded });
  assert.doesNotMatch(untrusted.done.headers.getSetCookie().join("\n"), /Secure/, "the header means nothing from an unnamed peer");
  config.accounts = normalizeAccounts({ ...JSON.parse(JSON.stringify({ github: { client_id: "cid" }, users: { viewer: "viewer" } })), trusted_proxies: ["127.0.0.1", "::1"] });
  try {
    const trusted = await signIn("code-viewer", { headers: forwarded });
    const lines = trusted.done.headers.getSetCookie();
    assert.ok(lines.length >= 2 && lines.every((line) => /; Secure/.test(line)), lines.join("\n"));
    assert.match(lines.find((line) => /^factory_session_\d+=/.test(line)), /HttpOnly; SameSite=Lax/);
    const plain = await signIn("code-viewer");
    assert.doesNotMatch(plain.done.headers.getSetCookie().join("\n"), /Secure/, "http stays without Secure");
  } finally {
    config.accounts = baseAccounts;
  }
});
test("an unmapped user gets no access, and goes back to sign-in with a code, not JSON", async () => {
  github.logins = { "code-stranger": "stranger" };
  const login = await signIn("code-stranger");
  assert.equal(login.done.status, 302);
  assert.equal(login.done.headers.get("location"), "/?signin=access");
  assert.equal(login.done.headers.getSetCookie().some((line) => /^factory_session_\d+=/.test(line) && !/Max-Age=0/.test(line)), false);
  assert.equal((await api("", "GET", "/issues")).status, 401);
});

test("someone outside every mapped team has no access even with a GitHub account", async () => {
  github.logins = { "code-newcomer": "newcomer" };
  github.teams = { newcomer: ["other-org/team"] };
  assert.equal((await signIn("code-newcomer")).done.headers.get("location"), "/?signin=access");
  github.teams = { newcomer: ["acme/reviewers"] };
  const login = await signIn("code-newcomer");
  assert.equal(login.done.headers.get("location"), "/");
  assert.equal((await (await api(login.cookie, "GET", "/session")).json()).user.role, "approver");
  github.teams = {};
});

test("a viewer reads but cannot approve or ask the assistant; an approver cannot change settings", async () => {
  github.logins = { "code-viewer": "viewer", "code-approver": "approver", "code-admin": "admin" };
  const viewer = (await signIn("code-viewer")).cookie;
  const approver = (await signIn("code-approver")).cookie;
  const admin = (await signIn("code-admin")).cookie;
  calls.length = 0;
  assert.equal((await api(viewer, "GET", "/issues")).status, 200);
  const approve = { action: "approve" };
  const refused = await api(viewer, "POST", "/issues/I-1/action", approve);
  assert.equal(refused.status, 403);
  assert.match((await refused.json()).error, /viewer/);
  assert.equal((await api(viewer, "POST", "/assistant", { question: "hi" })).status, 403);
  assert.equal((await api(viewer, "POST", "/issues", { body: "file this" })).status, 403);
  assert.deepEqual(calls, []);
  assert.equal((await api(approver, "POST", "/issues/I-1/action", approve)).status, 200);
  assert.equal((await api(approver, "POST", "/assistant", { question: "hi" })).status, 202);
  assert.equal((await api(approver, "POST", "/issues", { body: "file this" })).status, 201);
  assert.equal((await api(approver, "POST", "/settings", { check: "true" })).status, 403);
  assert.equal((await api(approver, "POST", "/pause", { paused: true })).status, 403);
  assert.equal((await api(approver, "POST", "/issues/I-1/action", { action: "undo" })).status, 403);
  assert.deepEqual(calls.map((entry) => entry[0]), ["act", "ask"]);
  assert.equal((await api(admin, "POST", "/pause", { paused: true })).status, 200);
  assert.equal((await api(admin, "POST", "/settings", { check: "true" })).status, 200);
});

test("a role taken away is refused on the next write", async () => {
  github.logins = { "code-member": "member" };
  github.teams = { member: ["acme/reviewers"] };
  const { cookie } = await signIn("code-member");
  assert.equal((await api(cookie, "POST", "/issues/I-1/action", { action: "comment", text: "a" })).status, 200);
  github.teams = { member: [] };
  const next = await api(cookie, "POST", "/issues/I-1/action", { action: "comment", text: "b" });
  assert.equal(next.status, 401);
  assert.equal((await api(cookie, "GET", "/issues")).status, 401, "the session is gone");
  github.teams = {};
});

test("a write is refused when GitHub cannot confirm the role, and a revoked credential ends access", async () => {
  github.logins = { "code-member": "member" };
  github.teams = { member: ["acme/reviewers"] };
  const { cookie } = await signIn("code-member");
  github.down = true;
  assert.equal((await api(cookie, "POST", "/issues/I-1/action", { action: "comment", text: "a" })).status, 503);
  assert.equal((await api(cookie, "GET", "/issues")).status, 200, "a read keeps what it knew");
  github.down = false;
  github.denied = true;
  assert.equal((await api(cookie, "POST", "/issues/I-1/action", { action: "comment", text: "a" })).status, 401);
  github.denied = false;
  github.teams = {};
});

test("a login removed from the configured list loses its role at once", async () => {
  github.logins = { "code-approver": "approver" };
  const { cookie } = await signIn("code-approver");
  const users = config.accounts.users;
  config.accounts = { ...baseAccounts, users: { ...users, approver: "viewer" } };
  try {
    assert.equal((await api(cookie, "POST", "/issues/I-1/action", { action: "approve" })).status, 403);
    config.accounts = { ...baseAccounts, users: {} };
    assert.equal((await api(cookie, "POST", "/issues/I-1/action", { action: "approve" })).status, 401);
  } finally {
    config.accounts = baseAccounts;
  }
});

test("sign out ends the session on the server, not just the cookie", async () => {
  github.logins = { "code-viewer": "viewer" };
  const { cookie } = await signIn("code-viewer");
  assert.equal((await api(cookie, "GET", "/issues")).status, 200);
  const out = await api(cookie, "POST", "/logout", {});
  assert.equal(out.status, 200);
  assert.match(out.headers.getSetCookie().join("\n"), /factory_session_\d+=; .*Max-Age=0/);
  assert.equal((await api(cookie, "GET", "/issues")).status, 401, "the old cookie no longer works");
});

test("an admin ends all sessions; nobody else can", async () => {
  github.logins = { "code-viewer": "viewer", "code-approver": "approver", "code-admin": "admin" };
  const viewer = (await signIn("code-viewer")).cookie;
  const approver = (await signIn("code-approver")).cookie;
  const admin = (await signIn("code-admin")).cookie;
  assert.equal((await api(approver, "POST", "/sessions/end-all", {})).status, 403);
  const ended = await api(admin, "POST", "/sessions/end-all", {});
  assert.equal(ended.status, 200);
  assert.ok((await ended.json()).ended >= 3);
  for (const cookie of [viewer, approver, admin]) assert.equal((await api(cookie, "GET", "/issues")).status, 401);
});

test("the sign-in state is single-use and bound to the browser that asked", async () => {
  github.logins = { "code-viewer": "viewer" };
  const start = await fetch(`${base}/api/auth/github/login`, { redirect: "manual" });
  const state = new URL(start.headers.get("location")).searchParams.get("state");
  const cookie = jar(cookiesOf(start));
  const callback = (headers) => fetch(`${base}/api/auth/github/callback?code=code-viewer&state=${state}`, { redirect: "manual", headers });
  const elsewhere = await callback({});
  assert.equal(elsewhere.headers.get("location"), "/?signin=state", "another browser has no cookie");
  assert.equal((await callback({ cookie: "factory_oauth_state=something-else" })).headers.get("location"), "/?signin=state");
  const first = await callback({ cookie });
  assert.equal(first.headers.get("location"), "/");
  const replay = await callback({ cookie });
  assert.equal(replay.headers.get("location"), "/?signin=state", "the state works once");
  assert.equal((await fetch(`${base}/api/auth/github/callback?code=code-viewer`, { redirect: "manual" })).headers.get("location"), "/?signin=state");
});

test("a failed callback goes back to sign-in with a code, whatever went wrong", async () => {
  github.logins = { "code-viewer": "viewer" };
  const attempt = async (query) => {
    const start = await fetch(`${base}/api/auth/github/login`, { redirect: "manual" });
    const state = new URL(start.headers.get("location")).searchParams.get("state");
    const done = await fetch(`${base}/api/auth/github/callback?${query}&state=${state}`, { redirect: "manual", headers: { cookie: jar(cookiesOf(start)) } });
    return [done.status, done.headers.get("location")];
  };
  assert.deepEqual(await attempt("error=access_denied"), [302, "/?signin=denied"]);
  assert.deepEqual(await attempt("code=wrong-code"), [302, "/?signin=failed"]);
  github.down = true;
  assert.deepEqual(await attempt("code=code-viewer"), [302, "/?signin=failed"]);
  github.down = false;
});

test("the login and callback keep the Host and Origin checks", async () => {
  assert.equal((await raw("/api/auth/github/login", { host: "evil.example" })).status, 421);
  assert.equal((await raw("/api/auth/github/callback?code=x&state=y", { host: `127.0.0.1:${config.port}`, origin: "https://evil.example" })).status, 403);
});

test("FACTORY_TOKEN stays an admin with accounts on; with no token, POST /api/login answers 401", async () => {
  const login = (token) => fetch(`${base}/api/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }) });
  assert.equal((await login("anything")).status, 401);
  assert.equal((await login("")).status, 401);
  config.token = "factory-token";
  try {
    const bearer = { authorization: "Bearer factory-token" };
    assert.equal((await api("", "POST", "/pause", { paused: true }, bearer)).status, 200);
    assert.equal((await login("wrong")).status, 401);
    assert.equal((await login("factory-token")).status, 200);
    assert.equal((await (await api("", "GET", "/session")).json()).token, true);
    // The workflows' token still opens only its calls.
    assert.equal((await api("", "POST", "/pause", { paused: true }, { authorization: "Bearer flows-token" })).status, 401);
  } finally {
    config.token = "";
  }
});

test("sign-in without a client secret says so on the sign-in screen", async () => {
  const env = config.env;
  config.env = {};
  const bare = { ...context, identityProvider: undefined, accounts: undefined };
  const handler = createServer(createHandler({ ...bare, config }, { webDir: dir }));
  await new Promise((done) => handler.listen(0, "127.0.0.1", done));
  try {
    config.port = handler.address().port;
    assert.equal((await raw("/api/auth/github/login", {})).location, "/?signin=setup");
  } finally {
    handler.close();
    config.env = env;
    config.port = server.address().port;
  }
});

test("accounts off: a token-only factory works as before", async () => {
  const plain = { ...config, accounts: normalizeAccounts(undefined), token: "t0", env: {} };
  const handler = createServer(createHandler({ config: plain, store, factory, runs: {}, repo: {} }, { webDir: dir }));
  await new Promise((done) => handler.listen(0, "127.0.0.1", done));
  try {
    plain.port = handler.address().port;
    const url = (path) => `http://127.0.0.1:${plain.port}/api${path}`;
    assert.equal((await fetch(url("/pause"), { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 401);
    assert.equal((await fetch(url("/pause"), { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer t0" }, body: JSON.stringify({ paused: true }) })).status, 200);
    assert.equal((await fetch(url("/auth/github/login"), { redirect: "manual" })).status, 404, "no sign-in route");
    const login = await fetch(url("/login"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: "t0" }) });
    assert.match(login.headers.get("set-cookie"), /^factory_token_\d+=t0; HttpOnly; SameSite=Strict/);
    const who = await (await fetch(url("/session"))).json();
    assert.deepEqual(who, { accounts: false, user: null, signed_in: false, token: true });
  } finally {
    handler.close();
  }
});

test("two factories on one host keep their own sign-in cookie, named by the port", () => {
  const factoryOn = (token) => createAccounts({ config: { token, accounts: normalizeAccounts(undefined), env: {}, stateDir: dir } });
  const a = factoryOn("token-a");
  const b = factoryOn("token-b");
  const at = (port, cookie = "") => ({ headers: { host: `127.0.0.1:${port}`, cookie } });
  const setA = a.tokenLogin({ token: "token-a" }, at(7433));
  const setB = b.tokenLogin({ token: "token-b" }, at(7434));
  assert.match(setA, /^factory_token_7433=token-a;/);
  assert.match(setB, /^factory_token_7434=token-b;/);
  // The browser sends both cookies to both ports: each factory reads its own.
  const jar = `${setA.split(";")[0]}; ${setB.split(";")[0]}`;
  assert.equal(a.identify(at(7433, jar))?.kind, "token");
  assert.equal(b.identify(at(7434, jar))?.kind, "token");
  // Another factory's cookie never signs in, under either name.
  assert.equal(a.identify(at(7433, "factory_token_7433=token-b")), null);
  assert.equal(a.identify(at(7433, "factory_token=token-b")), null);
  // A cookie set before names carried the port still works, and a Host without a port keeps the old name.
  assert.equal(a.identify(at(7433, "factory_token=token-a"))?.kind, "token");
  assert.match(a.tokenLogin({ token: "token-a" }, { headers: { host: "factory.example" } }), /^factory_token=token-a;/);
});
