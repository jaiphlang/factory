// A global npm install updates itself only with the package whose sha512 the
// release's signed manifest names. The launcher installs it with the
// running package moved aside, keeps it when healthy, and puts the old one
// back (with the backup) when not, or when the install itself fails.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { releaseKit } from "../../test/signed-release-kit.mjs";
import { asidePath, fetchVerifiedPackage, npmPrefix, npmUpdateBlocker } from "./npm-install.mjs";
import { checkPendingUpdate, openUpdate, settleUpdate } from "./update.mjs";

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

test("a package is kept only when its sha512 is the one the signed release names", async () => {
  const { stateDir } = install();
  const kit = releaseKit({ version: "0.1.2", tarball: Buffer.from("tarball") });
  const ok = await fetchVerifiedPackage({ version: "0.1.2", stateDir, fetch: kit.fetch, keys: kit.keys });
  assert.equal(readFileSync(ok.file, "utf8"), "tarball");
  assert.equal(ok.sha512, createHash("sha512").update("tarball").digest("hex"));
  assert.ok(kit.asked.includes("https://registry.npmjs.org/@jaiph/factory/-/factory-0.1.2.tgz"));

  kit.files["https://registry.npmjs.org/@jaiph/factory/-/factory-0.1.2.tgz"] = Buffer.from("other bytes");
  const swapped = await fetchVerifiedPackage({ version: "0.1.2", stateDir, fetch: kit.fetch, keys: kit.keys });
  assert.equal(swapped.error, "The package of 0.1.2 cannot be verified: npm serves other bytes than the signed release names.");
  assert.equal(existsSync(join(stateDir, "updates", "factory-0.1.2.tgz")), false);

  const unsigned = releaseKit({ version: "0.1.2", signed: false });
  assert.match((await fetchVerifiedPackage({ version: "0.1.2", stateDir, fetch: unsigned.fetch, keys: unsigned.keys })).error, /not signed yet/);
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

test("the launcher drops a request that does not match the signed release, whoever wrote it", async () => {
  const kit = releaseKit({ version: "0.1.2", commit: "a".repeat(40), tarball: Buffer.from("package") });
  const { stateDir } = install("0.1.1");
  const signed = JSON.parse(kit.manifest);
  pending(stateDir, "v0.1.2");
  assert.deepEqual(await checkPendingUpdate({ stateDir, fetch: kit.fetch, keys: kit.keys }), {}, "the package the signed release names goes ahead");
  assert.equal(existsSync(join(stateDir, "pending-update.json")), true);

  pending(stateDir, "v0.1.2", { body: "an agent's own package" });
  const forged = await checkPendingUpdate({ stateDir, fetch: kit.fetch, keys: kit.keys });
  assert.equal(forged.refused, "The update request names another package than the signed release v0.1.2, so this install was not moved.");
  assert.equal(existsSync(join(stateDir, "pending-update.json")), false);
  assert.equal(existsSync(join(stateDir, "updates")), false);

  const request = (fields) => writeFileSync(join(stateDir, "pending-update.json"), JSON.stringify(fields));
  request({ tag: "v0.1.2" });
  assert.match((await checkPendingUpdate({ stateDir, fetch: kit.fetch, keys: kit.keys })).refused, /another commit than the signed release/, "a checkout request needs the signed commit");
  request({ tag: "v0.1.2", commit: "b".repeat(40) });
  assert.match((await checkPendingUpdate({ stateDir, fetch: kit.fetch, keys: kit.keys })).refused, /another commit/);
  request({ tag: "v0.1.2", commit: signed.commit });
  assert.deepEqual(await checkPendingUpdate({ stateDir, fetch: kit.fetch, keys: kit.keys }), {});
  const unsigned = releaseKit({ version: "0.1.2", signed: false });
  assert.match((await checkPendingUpdate({ stateDir, fetch: unsigned.fetch, keys: unsigned.keys })).refused, /not signed yet, so this install was not moved\.$/);
  assert.deepEqual(await checkPendingUpdate({ stateDir, fetch: kit.fetch, keys: kit.keys }), {}, "no request, nothing to do");
});
