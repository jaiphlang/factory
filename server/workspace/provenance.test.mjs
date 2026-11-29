// Provenance of a release tag: a real git and ssh-keygen sign and verify the
// tags (skipped, with the reason, only when ssh-keygen is missing); the
// attestation path runs against a stand-in gh and release asset.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { isNewerPatch, tagStillAt, verifyProvenance } from "./provenance.mjs";

const keygen = spawnSync("ssh-keygen", ["-?"], { encoding: "utf8" });
const skip = keygen.error?.code === "ENOENT" ? "ssh-keygen is not installed, so the real OpenSSH signature test cannot run" : false;

const dirs = [];
const dir = () => {
  const made = mkdtempSync(join(tmpdir(), "provenance-"));
  dirs.push(made);
  return made;
};
after(() => dirs.forEach((made) => rmSync(made, { recursive: true, force: true })));

const sh = (cwd, ...args) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function key(root, name) {
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", name, "-f", join(root, name)], { stdio: "ignore" });
  return { file: join(root, name), pub: readFileSync(join(root, `${name}.pub`), "utf8").trim() };
}

const sign = (home, tag, signer) => sh(home, "-c", "gpg.format=ssh", "-c", `user.signingkey=${signer.file}`, "tag", "-s", "-m", tag, tag);

let home;
let pinned;
let other;
let signers;

before(() => {
  home = dir();
  sh(home, "init", "-q");
  writeFileSync(join(home, "a.txt"), "one\n");
  sh(home, "add", "a.txt");
  sh(home, "commit", "-q", "-m", "one");
  if (skip) return;
  const keys = dir();
  pinned = key(keys, "pinned");
  other = key(keys, "other");
  signers = join(keys, "allowed_signers");
  writeFileSync(signers, `git namespaces="git" ${pinned.pub}\n`);
});

const commitOf = () => sh(home, "rev-parse", "HEAD");
const offline = async () => { throw new Error("offline"); };
const check = (tag, extra = {}) => verifyProvenance({ home, tag, signers: signers ?? join(home, "none"), fetch: offline, run: async () => ({ status: 1, stderr: "no" }), ...extra });

test("a tag signed by the pinned key is accepted, and the commit it peels to is returned", { skip }, async () => {
  sign(home, "v0.1.1", pinned);
  assert.deepEqual(await check("v0.1.1"), { via: "signed tag", commit: commitOf() });
});

test("a tag signed by another key is refused with one sentence", { skip }, async () => {
  sign(home, "v0.1.2", other);
  const found = await check("v0.1.2");
  assert.equal(found.via, undefined);
  assert.equal(found.error, "v0.1.2 is not signed by the trusted release key, so this version stays in place.");
});

test("an unsigned annotated tag and a lightweight tag are refused", async () => {
  sh(home, "tag", "-a", "-m", "plain", "v0.1.3");
  sh(home, "tag", "v0.1.4");
  assert.match((await check("v0.1.3")).error, /not signed by the trusted release key/);
  assert.match((await check("v0.1.4")).error, /not signed by the trusted release key/);
});

test("a signed tag object published again under a new name is refused", { skip }, async () => {
  const object = sh(home, "rev-parse", "refs/tags/v0.1.1");
  sh(home, "update-ref", "refs/tags/v0.1.5", object);
  assert.match((await check("v0.1.5")).error, /not signed by the trusted release key/);
});

test("a tag that is not in the checkout cannot be verified", async () => {
  assert.match((await check("v0.9.9", { git: (cwd, args) => { throw new Error(args[0]); } })).error, /v0\.9\.9 cannot be found/);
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

// A stand-in release: gh accepts only an attestation built for `built`.
function standIn({ built, gh = "ok", asset = 200 }) {
  const calls = [];
  const fetch = async () => ({ status: asset, ok: asset === 200, text: async () => '{"version":"0.3.0"}' });
  const run = async (command, args) => {
    calls.push([command, args]);
    if (gh === "missing") return { status: null, stderr: "", error: Object.assign(new Error("spawn gh"), { code: "ENOENT" }) };
    const digest = args[args.indexOf("--source-digest") + 1];
    const ref = args[args.indexOf("--source-ref") + 1];
    const holds = gh === "ok" && digest === built && ref === "refs/tags/v0.3.0";
    return holds ? { status: 0, stderr: "" } : { status: 1, stderr: "verification failed" };
  };
  return { calls, fetch, run };
}

test("an attestation for this tag's commit, ref and workflow is accepted with that commit", async () => {
  sh(home, "tag", "v0.3.0");
  const commit = commitOf();
  const { calls, fetch, run } = standIn({ built: commit });
  assert.deepEqual(await verifyProvenance({ home, tag: "v0.3.0", signers, fetch, run }), { via: "attestation", commit });
  const args = calls[0][1];
  assert.equal(calls[0][0], "gh");
  assert.deepEqual(args.slice(0, 2), ["attestation", "verify"]);
  assert.ok(args.includes("--cert-identity") && args.includes("https://github.com/jaiphlang/factory/.github/workflows/release.yml@refs/tags/v0.3.0"));
  assert.equal(args[args.indexOf("--source-digest") + 1], commit);
  assert.equal(args[args.indexOf("--source-ref") + 1], "refs/tags/v0.3.0");
});

test("an attestation built from another commit than the tag's is refused", async () => {
  const { fetch, run } = standIn({ built: "0".repeat(40) });
  const found = await verifyProvenance({ home, tag: "v0.3.0", signers, fetch, run });
  assert.equal(found.via, undefined);
  assert.equal(found.error, "The release attestation of v0.3.0 does not match this release, so this version stays in place.");
});

test("no attestation, no gh, an unreadable asset and no network all fail closed with the signature sentence", async () => {
  const commit = sh(home, "rev-parse", "refs/tags/v0.3.0^{commit}");
  for (const stand of [standIn({ built: commit, gh: "missing" }), standIn({ built: commit, asset: 404 }), { fetch: offline, run: async () => ({ status: 0 }) }]) {
    const found = await verifyProvenance({ home, tag: "v0.3.0", signers, fetch: stand.fetch, run: stand.run });
    assert.equal(found.error, "v0.3.0 is not signed by the trusted release key, so this version stays in place.");
  }
});

test("only a later patch of the same major.minor is newer", () => {
  assert.equal(isNewerPatch("0.1.0", "0.1.1"), true);
  assert.equal(isNewerPatch("0.1.9", "0.1.10"), true);
  for (const next of ["0.1.0", "0.2.0", "1.1.1", "0.1.1-rc1"]) assert.equal(isNewerPatch("0.1.0", next), false, next);
  assert.equal(isNewerPatch("0.1.0-rc1", "0.1.1"), false);
  assert.equal(isNewerPatch("", "0.1.1"), false);
});
