import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { applyBehaviour } from "./config.mjs";
import { NO_ACCOUNTS, normalizeAccounts, readClientSecret } from "./accounts.mjs";

const message = (fn) => { try { fn(); } catch (error) { return error.message; } return ""; };

test("no accounts setting means accounts are off", () => {
  assert.equal(normalizeAccounts(undefined), NO_ACCOUNTS);
  assert.equal(normalizeAccounts({ users: { octocat: "admin" } }).enabled, false, "roles alone do not turn sign-in on");
});

test("accounts.github turns accounts on; logins and teams are lowercased", () => {
  const accounts = normalizeAccounts({
    github: { client_id: "Iv1.abc" }, users: { OctoCat: "admin" }, teams: { "Acme/Reviewers": "approver" },
    public_url: "https://factory.example.com/", trusted_proxies: ["10.0.0.5"],
  });
  assert.deepEqual(accounts, { enabled: true, clientId: "Iv1.abc", users: { octocat: "admin" }, teams: { "acme/reviewers": "approver" }, publicUrl: "https://factory.example.com", trustedProxies: ["10.0.0.5"] });
});

test("a bad accounts setting names what is wrong", () => {
  assert.match(message(() => normalizeAccounts({ github: {} })), /client_id/);
  assert.match(message(() => normalizeAccounts({ github: { client_id: "x" }, users: { octocat: "owner" } })), /viewer, approver or admin/);
  assert.match(message(() => normalizeAccounts({ github: { client_id: "x" }, teams: { reviewers: "viewer" } })), /org\/team-slug/);
  assert.match(message(() => normalizeAccounts({ github: { client_id: "x" }, public_url: "ftp://x" })), /public_url/);
  assert.match(message(() => normalizeAccounts({ github: { client_id: "x" }, trusted_proxies: "10.0.0.5" })), /trusted_proxies/);
  assert.match(message(() => normalizeAccounts({ github: { client_id: "x" }, client_secret: "nope" })), /unknown key "accounts.client_secret"/);
});

test("factory.json takes an accounts setting", () => {
  const config = applyBehaviour({ env: {}, workspace: "/tmp", cloneDir: "/tmp/clone" }, { accounts: { github: { client_id: "x" }, users: { a: "viewer" } } });
  assert.equal(config.accounts.enabled, true);
});

test("the client secret comes from the environment or the state directory, never factory.json", () => {
  const dir = mkdtempSync(join(tmpdir(), "secret-"));
  try {
    assert.equal(readClientSecret({}, dir), "");
    writeFileSync(join(dir, "github-client-secret"), "from-file\n");
    assert.equal(readClientSecret({}, dir), "from-file");
    assert.equal(readClientSecret({ FACTORY_GITHUB_CLIENT_SECRET: "from-env" }, dir), "from-env");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
