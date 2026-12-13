// A global npm install updates itself only with a package whose npm
// provenance verifies for that release tag. The launcher installs it with the
// running package moved aside, keeps it when healthy, and puts the old one
// back (with the backup) when not, or when the install itself fails.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { asidePath, fetchVerifiedPackage, npmPrefix, npmUpdateBlocker } from "./npm-install.mjs";
import { openUpdate, settleUpdate } from "./update.mjs";

const dirs = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const fresh = () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-npm-"));
  dirs.push(dir);
  return dir;
};

// <prefix>/lib/node_modules/@jaiph/factory on `version`, and a state directory.
function install(version = "0.1.1") {
  const prefix = fresh();
  const home = join(prefix, "lib", "node_modules", "@jaiph", "factory");
  mkdirSync(home, { recursive: true });
  mkdirSync(join(prefix, "bin"));
  writeFileSync(join(home, "package.json"), JSON.stringify({ name: "@jaiph/factory", version }));
  const stateDir = join(fresh(), "state");
  mkdirSync(join(stateDir, "ledger"), { recursive: true });
  writeFileSync(join(stateDir, "ledger", "issues.csv"), "before\n");
  return { prefix, home, stateDir };
}

// A downloaded package in <stateDir>/updates and the pending request for it.
function pending(stateDir, tag, { body = "package", sha512 } = {}) {
  const dir = join(stateDir, "updates");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `factory-${tag.slice(1)}.tgz`);
  writeFileSync(file, body);
  const digest = sha512 ?? createHash("sha512").update(body).digest("hex");
  writeFileSync(join(stateDir, "pending-update.json"), JSON.stringify({ tag, package: file, sha512: digest }));
  return file;
}

// npm install: writes the new package.json where npm would put it.
const npmInstalls = (home, version, calls = []) => (args) => {
  calls.push(args);
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "package.json"), JSON.stringify({ name: "@jaiph/factory", version }));
};
const versionOf = (home) => JSON.parse(readFileSync(join(home, "package.json"), "utf8")).version;
const child = () => ({ exitCode: null, signalCode: null, kill() { this.exitCode = 0; } });
const fastClock = () => {
  let ms = 0;
  return { nowMs: () => ms, sleep: async (n) => { ms += n; } };
};

test("a global install's prefix is read from its path; anything else is not global", () => {
  const { prefix, home } = install();
  assert.equal(npmPrefix(home), prefix);
  assert.equal(npmPrefix(join(fresh(), "node_modules", "@jaiph", "factory")), null);
  assert.equal(npmUpdateBlocker(home), null);
  assert.match(npmUpdateBlocker(join(fresh(), "node_modules", "@jaiph", "factory")), /not a global install/);
});

test("a package is kept only when gh verifies its npm provenance for that tag", async () => {
  const { stateDir } = install();
  const calls = [];
  const fetch = async (url) => (url.endsWith(".tgz")
    ? { status: 200, ok: true, arrayBuffer: async () => new TextEncoder().encode("tarball").buffer }
    : { status: 200, ok: true, json: async () => ({ attestations: [{ predicateType: "https://slsa.dev/provenance/v1", bundle: { b: 1 } }] }) });
  const ok = await fetchVerifiedPackage({ version: "0.1.2", stateDir, fetch, run: async (command, args) => { calls.push(args); return { status: 0, stderr: "" }; } });
  assert.equal(readFileSync(ok.file, "utf8"), "tarball");
  assert.equal(ok.sha512, createHash("sha512").update("tarball").digest("hex"));
  const args = calls[0];
  assert.deepEqual(args.slice(args.indexOf("--cert-identity"), args.indexOf("--cert-identity") + 2), ["--cert-identity", "https://github.com/jaiphlang/factory/.github/workflows/release.yml@refs/tags/v0.1.2"]);
  assert.ok(args.includes("--bundle") && args.includes("sha512"));

  const bad = await fetchVerifiedPackage({ version: "0.1.2", stateDir, fetch, run: async () => ({ status: 1, stderr: "no match" }) });
  assert.match(bad.error, /^The package of 0\.1\.2 cannot be verified: its attestation did not verify \(no match\)\.$/);
  assert.equal(existsSync(join(stateDir, "updates")), false);

  const none = await fetchVerifiedPackage({ version: "0.1.2", stateDir, fetch: async (url) => (url.endsWith(".tgz") ? fetch(url) : { status: 404, ok: false }), run: async () => ({ status: 0 }) });
  assert.match(none.error, /npm has no provenance for it \(HTTP 404\)/);
});

test("a healthy npm update keeps the new package and drops the old one", async () => {
  const { home, stateDir } = install("0.1.1");
  pending(stateDir, "v0.1.2");
  const calls = [];
  const update = openUpdate({ home, stateDir, env: {}, npm: npmInstalls(home, "0.1.2", calls) });
  assert.equal(update.watch, true);
  assert.equal(update.previous, "v0.1.1");
  assert.ok(calls[0].includes("--ignore-scripts") && calls[0].includes("--global"));
  assert.equal(versionOf(home), "0.1.2");
  assert.equal(existsSync(join(stateDir, "updates")), false);
  const outcome = await settleUpdate({ ...update, child: child(), env: {}, healthy: async () => true, ...fastClock() });
  assert.equal(outcome, "kept");
  assert.equal(existsSync(asidePath(home)), false);
  assert.equal(existsSync(join(stateDir, "update.json")), false);
});

test("an npm update that is not healthy puts the old package and the backup back", async () => {
  const { home, stateDir } = install("0.1.1");
  pending(stateDir, "v0.1.2");
  const update = openUpdate({ home, stateDir, env: { FACTORY_UPDATE_DEADLINE: "1" }, npm: npmInstalls(home, "0.1.2") });
  writeFileSync(join(stateDir, "ledger", "issues.csv"), "migrated\n");
  const outcome = await settleUpdate({ ...update, child: child(), env: { FACTORY_UPDATE_DEADLINE: "1" }, healthy: async () => false, ...fastClock() });
  assert.equal(outcome, "rolled");
  assert.equal(versionOf(home), "0.1.1");
  assert.equal(readFileSync(join(stateDir, "ledger", "issues.csv"), "utf8"), "before\n");
  assert.equal(existsSync(asidePath(home)), false);
});

test("a package that changed after it was verified, or a failed install, leaves the running one", () => {
  const { home, stateDir } = install("0.1.1");
  pending(stateDir, "v0.1.2", { sha512: "0".repeat(128) });
  assert.throws(() => openUpdate({ home, stateDir, env: {}, npm: npmInstalls(home, "0.1.2") }), /^Error: The update to v0\.1\.2 did not start \(the package changed after it was verified\), so this install was not changed\.$/);
  assert.equal(versionOf(home), "0.1.1");

  pending(stateDir, "v0.1.2");
  assert.throws(() => openUpdate({ home, stateDir, env: {}, npm: () => { throw new Error("network down"); } }), /did not start \(network down\)/);
  assert.equal(versionOf(home), "0.1.1");
  assert.equal(existsSync(asidePath(home)), false);
  assert.equal(existsSync(join(stateDir, "update.json")), false);
});

test("a request whose package is outside the updates folder is refused", () => {
  const { home, stateDir } = install("0.1.1");
  const elsewhere = join(fresh(), "factory-0.1.2.tgz");
  writeFileSync(elsewhere, "x");
  writeFileSync(join(stateDir, "pending-update.json"), JSON.stringify({ tag: "v0.1.2", package: elsewhere, sha512: "0".repeat(128) }));
  const update = openUpdate({ home, stateDir, env: {}, npm: () => assert.fail("installed") });
  assert.equal(update.watch, false);
  assert.match(update.refused, /not a release tag/);
});

test("a launcher that stopped mid-install puts the old package back and restores the backup", () => {
  const { home, stateDir } = install("0.1.1");
  pending(stateDir, "v0.1.2");
  const update = openUpdate({ home, stateDir, env: {}, npm: npmInstalls(home, "0.1.2") });
  // The new package vanished before it was healthy: only the aside is left.
  rmSync(home, { recursive: true });
  writeFileSync(join(stateDir, "ledger", "issues.csv"), "migrated\n");
  const again = openUpdate({ home, stateDir, env: {} });
  assert.deepEqual(again, { watch: false, restored: true });
  assert.equal(versionOf(home), "0.1.1");
  assert.equal(readFileSync(join(stateDir, "ledger", "issues.csv"), "utf8"), "before\n");
  assert.ok(update.backup);
});
