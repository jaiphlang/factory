// CI and the release: every workflow action is pinned by commit SHA, no
// workflow runs untrusted code with secrets, the release notes come from
// CHANGELOG.md, and the version in package.json is the one /api/status shows.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { api, home, useFactory } from "./harness.mjs";

useFactory();

const read = (path) => readFileSync(join(home, path), "utf8");
const workflowDir = ".github/workflows";
const workflows = readdirSync(join(home, workflowDir)).filter((name) => /\.ya?ml$/.test(name)).map((name) => ({ name, text: read(join(workflowDir, name)) }));
const version = JSON.parse(read("package.json")).version;

test("CI, the secret scan and the release workflow exist", () => {
  assert.deepEqual(workflows.map((w) => w.name).sort(), ["ci.yml", "release.yml", "secret-scan.yml"]);
});

test("every workflow action is pinned by a 40-hex commit SHA", () => {
  let count = 0;
  for (const { name, text } of workflows) {
    for (const [, ref] of text.matchAll(/^\s*(?:-\s+)?uses:\s*["']?([^\s"'#]+)/gm)) {
      if (ref.startsWith("./")) continue; // a workflow of this repository, at the same commit
      count++;
      assert.match(ref, /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/, `${name}: ${ref} is not pinned by SHA`);
    }
  }
  assert.ok(count >= 10, `found ${count} actions`);
});

test("workflows use minimal permissions and never pull_request_target", () => {
  for (const { name, text } of workflows) {
    assert.doesNotMatch(text, /pull_request_target/, name);
    assert.match(text, /^permissions:/m, `${name} sets permissions at the top`);
    assert.doesNotMatch(text, /write-all|secrets\.(?!GITHUB_TOKEN\b)/, `${name} uses only the built-in token`);
  }
  const release = workflows.find((w) => w.name === "release.yml").text;
  assert.match(release, /^permissions: \{\}$/m);
  assert.doesNotMatch(release, /git push|git commit/, "the release never commits back");
  assert.doesNotMatch(release, /PUBLISH_NPM|NPM_TOKEN|NODE_AUTH_TOKEN/, "npm publish uses trusted publishing, not a token");
  const gateAt = release.indexOf("bin/release publish-gate");
  const publishAt = release.search(/npm publish "\.\/factory-\$\{GITHUB_REF_NAME#v\}\.tgz" --provenance --access public/);
  assert.doesNotMatch(release, /npm publish --provenance/, "npm publishes the packed tarball release.json names, never a fresh pack");
  assert.ok(gateAt !== -1 && publishAt !== -1 && gateAt < publishAt, "the gate decides before publish");
  assert.match(release, /needs: \[checks, release\]/);
  assert.match(release, /id-token: write/);
  assert.match(release, /gh attestation verify/);
  assert.match(release, /\.tgz" --provenance --access public --tag next/);
  assert.match(release, /\.tgz" --provenance --access public --tag latest/);
});

test("CI installs the Jaiph version the worker image is built on", () => {
  const ci = /setup-jaiph@[0-9a-f]{40} # v([\d.]+)\n\s+with:\n\s+version: ([\d.]+)/.exec(workflows.find((w) => w.name === "ci.yml").text);
  const runtime = /jaiph-runtime:([\d.]+)@sha256:/.exec(read("docker/Dockerfile"))[1];
  assert.ok(ci, "ci.yml installs a pinned Jaiph");
  assert.equal(ci[1], runtime);
  assert.equal(ci[2], runtime);
});

test("the release notes of the package version come from CHANGELOG.md", () => {
  const notes = execFileSync(join(home, "bin", "release"), ["notes"], { encoding: "utf8" });
  // The notes are the body of the package version's own section, whatever the version is.
  const changelog = readFileSync(join(home, "CHANGELOG.md"), "utf8");
  const section = changelog.split(new RegExp(`^## \\[${version.replace(/\./g, "\\.")}\\][^\\n]*\\n`, "m"))[1];
  assert.ok(section, `CHANGELOG.md has a section for ${version}`);
  assert.ok(notes.trim().length > 0 && section.startsWith(`\n${notes.trim().split("\n")[0]}`), "the notes start where the version's section starts");
  assert.doesNotMatch(notes, /^## /m);
  assert.equal(execFileSync(join(home, "bin", "release"), ["check-tag", `v${version}`], { encoding: "utf8" }).trim(), version);
  assert.throws(() => execFileSync(join(home, "bin", "release"), ["check-tag", "v9.9.9"], { stdio: "pipe" }), /is not v/);
});

test("publish-gate prints latest for this package and skips otherwise", () => {
  const bin = join(home, "bin", "release");
  const run = (...args) => execFileSync(bin, args, { encoding: "utf8" });
  assert.equal(run("publish-gate", `v${version}`, "pass", "present").trim(), "publish --tag latest");
  assert.match(run("publish-gate", "v9.9.9", "pass", "present"), /^skip: the tag v9\.9\.9 is not v/);
  assert.match(run("publish-gate", `v${version}`, "fail", "present"), /CI did not pass on this commit/);
  assert.match(run("publish-gate", `v${version}`, "pass", "absent"), /the release attestation is not present/);
  assert.throws(() => run("publish-gate", `v${version}`, "success", "yes"), /usage: bin\/release publish-gate/);
});

test("/api/status shows the version in package.json", async () => {
  assert.match(version, /^\d+\.\d+\.\d+/);
  assert.equal((await api("/api/status")).json.version, version);
});
