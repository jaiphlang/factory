// API tokens over HTTP: creation shows the value once, a revoked or expired
// token is refused, the role table applies, and only admins manage tokens.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { ApiTokens, normalizeAccounts } from "../workspace/index.mjs";
import { createAccounts } from "./accounts.mjs";
import { createHandler } from "./index.mjs";

const dir = mkdtempSync(join(tmpdir(), "api-tokens-"));
const calls = [];
const factory = {
  baseBranch: "main", paused: false, waitReason: () => null, children: () => [], policy: {}, check: "",
  act: async (id, action) => { calls.push(["act", id, action]); },
  updateSettings: async () => { calls.push(["settings"]); },
};
const store = { getIssue: (id) => ({ id, state: "review" }), listIssues: () => [] };
let clock = Date.parse("2026-01-01T00:00:00Z");
const config = { host: "127.0.0.1", port: 0, publicHosts: [], token: "ui-token", flowsToken: "flows-token", stateDir: dir, env: {}, accounts: normalizeAccounts(undefined) };
const apiTokens = new ApiTokens(dir, { now: () => clock });
const server = createServer(createHandler({ config, store, factory, runs: {}, repo: {}, apiTokens }, { webDir: dir }));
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

const call = (bearer, method, path, body) => fetch(`${base}/api${path}`, {
  method,
  headers: { authorization: `Bearer ${bearer}`, ...(body ? { "content-type": "application/json" } : {}) },
  ...(body ? { body: JSON.stringify(body) } : {}),
});
const make = async (role, extra = {}) => (await call("ui-token", "POST", "/tokens", { name: `${role} key`, kind: "automation", role, days: 30, ...extra })).json();
const approve = (bearer) => call(bearer, "POST", "/issues/I-1/action", { action: "approve" });

test("an admin creates a token, sees the value once, and the list has only a prefix and metadata", async () => {
  const made = await make("approver");
  assert.match(made.token, /^fct_/);
  assert.equal(made.role, "approver");
  const listed = await (await call("ui-token", "GET", "/tokens")).text();
  assert.equal(listed.includes(made.token), false, "the value is not listed");
  assert.equal(listed.includes(made.token.slice(4)), false);
  assert.match(listed, new RegExp(made.prefix));
  assert.equal(listed.includes("hash"), false);
  assert.equal((await approve(made.token)).status, 200);
  assert.deepEqual(calls.at(-1), ["act", "I-1", "approve"]);
});

test("the value is stored hashed in an owner-only file and is in no read or Settings answer", async () => {
  const made = await make("viewer");
  const file = join(dir, "api-tokens.json");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(readFileSync(file, "utf8").includes(made.token), false);
  const read = await (await call(made.token, "GET", "/issues")).text();
  assert.equal(read.includes(made.token), false);
  for (const accounts of [createAccounts({ config, apiTokens })]) assert.equal(JSON.stringify(accounts.info()).includes(made.token), false, "no value in what Settings shows");
});

test("a revoked token is refused with 401", async () => {
  const made = await make("approver");
  assert.equal((await approve(made.token)).status, 200);
  assert.equal((await call("ui-token", "POST", `/tokens/${made.id}/revoke`, {})).status, 200);
  assert.equal((await approve(made.token)).status, 401);
  assert.equal((await call(made.token, "GET", "/issues")).status, 401);
});

test("an expired token is refused with 401", async () => {
  const made = await make("approver", { days: 1 });
  assert.equal((await call(made.token, "GET", "/issues")).status, 200);
  clock += 2 * 24 * 60 * 60 * 1000;
  try {
    assert.equal((await call(made.token, "GET", "/issues")).status, 401);
  } finally {
    clock -= 2 * 24 * 60 * 60 * 1000;
  }
});

test("a viewer token reads but cannot approve, and an approver token cannot change settings", async () => {
  const viewer = await make("viewer");
  const approver = await make("approver");
  assert.equal((await call(viewer.token, "GET", "/issues")).status, 200);
  const before = calls.length;
  const refused = await approve(viewer.token);
  assert.equal(refused.status, 403);
  assert.match((await refused.json()).error, /viewer/);
  assert.equal((await call(approver.token, "POST", "/settings", { max_agents: 2 })).status, 403);
  assert.equal(calls.length, before);
});

test("only admins manage tokens", async () => {
  const approver = await make("approver");
  const viewer = await make("viewer");
  const admin = await make("admin");
  for (const bearer of [viewer.token, approver.token]) {
    assert.equal((await call(bearer, "GET", "/tokens")).status, 403);
    assert.equal((await call(bearer, "POST", "/tokens", { name: "x", kind: "automation", role: "admin", days: 1 })).status, 403);
    assert.equal((await call(bearer, "POST", `/tokens/${viewer.id}/revoke`, {})).status, 403);
  }
  assert.equal((await call(admin.token, "GET", "/tokens")).status, 200);
  assert.equal((await call(admin.token, "POST", `/tokens/${viewer.id}/revoke`, {})).status, 200);
});

test("bad fields are refused with 400, a token for a user needs a login", async () => {
  for (const body of [{ name: "", kind: "automation", role: "viewer", days: 1 }, { name: "a", kind: "other", role: "viewer", days: 1 }, { name: "a", kind: "automation", role: "root", days: 1 }, { name: "a", kind: "automation", role: "viewer", days: 0 }, { name: "a", kind: "user", role: "viewer", days: 1 }]) {
    assert.equal((await call("ui-token", "POST", "/tokens", body)).status, 400, JSON.stringify(body));
  }
  const person = await make("viewer", { kind: "user", user: "octocat" });
  assert.equal(person.user, "octocat");
});

test("an unknown token is 401 and a missing or damaged store is an empty one", async () => {
  assert.equal((await call("fct_nope", "GET", "/issues")).status, 401);
  const lone = new ApiTokens(join(dir, "missing"));
  assert.deepEqual(lone.list(), []);
  assert.equal(lone.check("fct_x").status, "unknown");
  writeFileSync(join(dir, "api-tokens.json"), "not json");
  assert.deepEqual(apiTokens.list(), []);
});
