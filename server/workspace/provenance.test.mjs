// Provenance of a release tag for the automatic update: the release's
// manifest must be signed by a pinned key, and the tag must peel to the
// commit it names. A real git; a stand-in GitHub serving the signed files.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { releaseKit } from "../../test/signed-release-kit.mjs";
import { isNewerPatch, tagStillAt, verifyProvenance } from "./provenance.mjs";

const dirs = [];
after(() => dirs.forEach((made) => rmSync(made, { recursive: true, force: true })));

const sh = (cwd, ...args) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

let home;
before(() => {
  home = mkdtempSync(join(tmpdir(), "provenance-"));
  dirs.push(home);
  sh(home, "init", "-q");
  writeFileSync(join(home, "a.txt"), "one\n");
  sh(home, "add", "a.txt");
  sh(home, "commit", "-q", "-m", "one");
  sh(home, "tag", "v0.3.0");
});

const commitOf = () => sh(home, "rev-parse", "HEAD");

test("a signed release whose commit is the tag's is accepted with that commit", async () => {
  const kit = releaseKit({ version: "0.3.0", commit: commitOf() });
  assert.deepEqual(await verifyProvenance({ home, tag: "v0.3.0", fetch: kit.fetch, keys: kit.keys }), { via: "signed release", commit: commitOf() });
});

test("a signed release that names another commit than the tag's is refused", async () => {
  const kit = releaseKit({ version: "0.3.0", commit: "e".repeat(40) });
  assert.equal((await verifyProvenance({ home, tag: "v0.3.0", fetch: kit.fetch, keys: kit.keys })).error, "v0.3.0 does not point at the commit its signed release names, so this version stays in place.");
});

test("an unsigned release, another key, and no network all fail closed", async () => {
  const unsigned = releaseKit({ version: "0.3.0", commit: commitOf(), signed: false });
  assert.match((await verifyProvenance({ home, tag: "v0.3.0", fetch: unsigned.fetch, keys: unsigned.keys })).error, /it is not signed yet\. This version stays in place\.$/);
  const kit = releaseKit({ version: "0.3.0", commit: commitOf() });
  assert.match((await verifyProvenance({ home, tag: "v0.3.0", fetch: kit.fetch, keys: releaseKit().keys })).error, /does not verify/);
  const offline = await verifyProvenance({ home, tag: "v0.3.0", fetch: async () => { throw new Error("offline"); }, keys: kit.keys });
  assert.match(offline.error, /could not be read \(offline\)/);
});

test("a tag that is not in the checkout cannot be verified", async () => {
  assert.match((await verifyProvenance({ home, tag: "v0.9.9", git: (cwd, args) => { throw new Error(args[0]); } })).error, /v0\.9\.9 cannot be found/);
  assert.match((await verifyProvenance({ home, tag: "main" })).error, /not a version number/);
});

test("tagStillAt notices a tag that moved after it was verified", () => {
  sh(home, "tag", "v0.2.0");
  const before = commitOf();
  assert.equal(tagStillAt({ home, tag: "v0.2.0", commit: before }), true);
  writeFileSync(join(home, "a.txt"), "two\n");
  sh(home, "commit", "-q", "-am", "two");
  sh(home, "tag", "-f", "v0.2.0");
  assert.equal(tagStillAt({ home, tag: "v0.2.0", commit: before }), false);
  assert.equal(tagStillAt({ home, tag: "v0.2.1", commit: before }), false);
});

test("only a later patch of the same major.minor is newer", () => {
  assert.equal(isNewerPatch("0.1.0", "0.1.1"), true);
  assert.equal(isNewerPatch("0.1.9", "0.1.10"), true);
  for (const next of ["0.1.0", "0.2.0", "1.1.1", "0.1.1-rc1"]) assert.equal(isNewerPatch("0.1.0", next), false, next);
  assert.equal(isNewerPatch("0.1.0-rc1", "0.1.1"), false);
  assert.equal(isNewerPatch("", "0.1.1"), false);
});
