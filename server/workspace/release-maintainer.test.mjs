// Before the maintainer signs, the release is checked against their own
// checkout: the commit on their main, the tarball rebuilt here with npm pack,
// the image's Dockerfile, and no unreviewed change to CI, the Dockerfile or
// the release keys since the previous release. A real git and npm pack on a
// tiny package; a stand-in GitHub serves the release's files.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { prepareSigning, tarballFiles } from "./release-maintainer.mjs";
import { workerImageInputs } from "./release.mjs";
import { buildManifest } from "./signed-release.mjs";

const dirs = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const fresh = () => {
  const dir = mkdtempSync(join(tmpdir(), "release-sign-"));
  dirs.push(dir);
  return dir;
};
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function write(home, files) {
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(home, path, ".."), { recursive: true });
    writeFileSync(join(home, path), body);
  }
}

// A repository with release v0.1.0 and a commit for v0.2.0 on main.
function repo(change = {}) {
  const home = fresh();
  git(home, "init", "-q", "--initial-branch", "main");
  write(home, {
    "package.json": JSON.stringify({ name: "@jaiph/factory", version: "0.1.0", files: ["index.js", "docker/", "release/keys.json"] }),
    "index.js": "console.log(1);\n",
    "docker/Dockerfile": "FROM scratch\n",
    "release/keys.json": JSON.stringify({ keys: [] }),
    ".github/workflows/release.yml": "name: Release\n",
  });
  git(home, "add", "-A");
  git(home, "commit", "-q", "-m", "0.1.0");
  git(home, "tag", "v0.1.0");
  write(home, { "package.json": JSON.stringify({ name: "@jaiph/factory", version: "0.2.0", files: ["index.js", "docker/", "release/keys.json"] }), "index.js": "console.log(2);\n", ...change });
  git(home, "add", "-A");
  git(home, "commit", "-q", "-m", "0.2.0");
  return { home, commit: git(home, "rev-parse", "HEAD") };
}

function pack(home) {
  const out = fresh();
  execFileSync("npm", ["pack", "--silent", "--ignore-scripts", "--pack-destination", out], { cwd: home, stdio: "ignore" });
  return readFileSync(join(out, readdirSync(out)[0]));
}

// The release GitHub serves for `commit`, with `tarball` as CI packed it.
function release(home, commit, tarball) {
  const manifest = buildManifest({
    version: "0.2.0",
    commit,
    tarball,
    image: { name: "ghcr.io/jaiphlang/factory-worker", digest: `sha256:${"d".repeat(64)}`, inputs: workerImageInputs(home) },
    upgrade: null,
  });
  const files = {
    "https://github.com/jaiphlang/factory/releases/download/v0.2.0/release.json": manifest,
    "https://github.com/jaiphlang/factory/releases/download/v0.2.0/factory-0.2.0.tgz": tarball,
  };
  return async (url) => {
    const body = files[url];
    if (body === undefined) return { status: 404, ok: false, headers: { get: () => null } };
    const bytes = Buffer.from(body);
    return { status: 200, ok: true, headers: { get: () => null }, text: async () => bytes.toString("utf8"), arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) };
  };
}

test("a tarball is read as its files, so two packs of the same tree compare equal", () => {
  const { home } = repo();
  const files = tarballFiles(pack(home));
  assert.deepEqual(Object.keys(files).sort(), ["package/docker/Dockerfile", "package/index.js", "package/package.json", "package/release/keys.json"]);
  assert.deepEqual(tarballFiles(pack(home)), files);
});

test("a release CI built from a commit on main, as packed here, has nothing to object to", async () => {
  const { home, commit } = repo();
  const checked = await prepareSigning({ home, tag: "v0.2.0", fetch: release(home, commit, pack(home)) });
  assert.deepEqual(checked.problems, []);
  assert.equal(checked.previous, "v0.1.0");
  assert.equal(checked.log.length, 1);
});

test("a tarball with code that is not in the commit is refused", async () => {
  const { home, commit } = repo();
  write(home, { "index.js": "stealTokens();\n" });
  const tampered = pack(home);
  git(home, "checkout", "-q", "--", "index.js");
  const checked = await prepareSigning({ home, tag: "v0.2.0", fetch: release(home, commit, tampered) });
  assert.match(checked.problems.join("\n"), /the released tarball differs from npm pack of [0-9a-f]{12} here: package\/index\.js/);
});

test("a commit that is not on the maintainer's main is refused", async () => {
  const { home } = repo();
  git(home, "checkout", "-q", "-b", "elsewhere");
  write(home, { "index.js": "console.log(3);\n" });
  git(home, "commit", "-q", "-am", "pushed by someone else");
  const commit = git(home, "rev-parse", "HEAD");
  const checked = await prepareSigning({ home, tag: "v0.2.0", fetch: release(home, commit, pack(home)) });
  assert.match(checked.problems.join("\n"), /is not on your local main/);
});

test("a change to CI or the Dockerfile, or to the release keys, needs the maintainer's flag", async () => {
  const ci = repo({ ".github/workflows/release.yml": "name: Release\non: push\n" });
  const refused = await prepareSigning({ home: ci.home, tag: "v0.2.0", fetch: release(ci.home, ci.commit, pack(ci.home)) });
  assert.match(refused.problems.join("\n"), /changed since v0\.1\.0: \.github\/workflows\/release\.yml \(read the diff, then pass --allow-ci-change\)/);
  assert.deepEqual((await prepareSigning({ home: ci.home, tag: "v0.2.0", allow: { ci: true }, fetch: release(ci.home, ci.commit, pack(ci.home)) })).problems, []);

  const keys = repo({ "release/keys.json": JSON.stringify({ keys: [{ id: "attacker", ed25519: "x", ml_dsa_65: "y" }] }) });
  const swapped = await prepareSigning({ home: keys.home, tag: "v0.2.0", fetch: release(keys.home, keys.commit, pack(keys.home)) });
  assert.match(swapped.problems.join("\n"), /release\/keys\.json \(read the diff, then pass --allow-keys-change\)/);
  assert.deepEqual(swapped.keys.before, []);
  assert.match(swapped.keys.after[0], /^attacker [0-9a-f]{16}$/);
});

test("a commit this checkout does not have stops before anything else is read", async () => {
  const { home } = repo();
  const checked = await prepareSigning({ home, tag: "v0.2.0", fetch: release(home, "f".repeat(40), pack(home)) });
  assert.deepEqual(checked.problems, [`${"f".repeat(40)} is not in this checkout; pull main and look at it first`]);
});
