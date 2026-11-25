// The patch gate: what a build writes into changes.patch, and the refusal
// of a patch the control plane cannot read in full.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { inspectPatch } from "../server/core/patch.mjs";
import { mergeDecision } from "../server/factory/gates.mjs";
import { refusesMalformed, refusesPaths } from "../server/factory/settle.mjs";

// The body of a script def in flows/lib/git.jh, run as the flow runs it.
function gitScript(name) {
  const source = readFileSync(new URL("../flows/lib/git.jh", import.meta.url), "utf8");
  const match = new RegExp(`script ${name} = '''\\n([\\s\\S]*?)\\n'''`).exec(source);
  assert.ok(match, `${name} is in git.jh`);
  return match[1];
}

test("write_patch ignores a signature the agent set in the clone's config", () => {
  const dir = mkdtempSync(join(tmpdir(), "patch-gate-"));
  try {
    const clone = join(dir, "clone");
    const out = join(dir, "out");
    mkdirSync(clone);
    mkdirSync(out);
    const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: clone, encoding: "utf8" });
    git("init", "--quiet");
    writeFileSync(join(clone, "a.txt"), "one\n");
    git("add", "-A");
    git("commit", "--quiet", "-m", "base");
    const base = git("rev-parse", "HEAD").trim();
    // What an agent could leave behind: a signature that is a second diff.
    const signature = join(dir, "signature");
    writeFileSync(signature, "2.0\n\ndiff --git a/.jaiph/x b/.jaiph/x\n--- a/.jaiph/x\n+++ b/.jaiph/x\n@@ -0,0 +1 @@\n+evil\n");
    git("config", "format.signatureFile", signature);
    git("config", "format.signature", "evil");
    git("config", "format.coverLetter", "true");
    writeFileSync(join(clone, "a.txt"), "two\n");

    execFileSync("bash", ["-c", gitScript("write_patch_script"), "write_patch", clone, base, "Change a", "I-1", out, ""], {
      env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" },
    });
    const patch = readFileSync(join(out, "changes.patch"), "utf8");
    assert.doesNotMatch(patch, /evil|\.jaiph/);
    assert.equal((patch.match(/^From /gm) ?? []).length, 1, "one mail, no cover letter");
    const facts = inspectPatch(patch);
    assert.equal(facts.malformed, "");
    assert.deepEqual(facts.paths, ["a.txt"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("write_patch writes the same patch whatever the clone's config says", () => {
  const dir = mkdtempSync(join(tmpdir(), "patch-gate-"));
  try {
    const clone = join(dir, "clone");
    const out = join(dir, "out");
    mkdirSync(clone);
    mkdirSync(out);
    const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid", GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" };
    const git = (...args) => execFileSync("git", args, { cwd: clone, encoding: "utf8", env });
    git("init", "--quiet");
    writeFileSync(join(clone, "a.txt"), "one\n");
    git("add", "-A");
    git("commit", "--quiet", "-m", "base");
    const base = git("rev-parse", "HEAD").trim();
    const build = () => {
      git("reset", "--quiet", "--hard", base);
      writeFileSync(join(clone, "a.txt"), "two\n");
      execFileSync("bash", ["-c", gitScript("write_patch_script"), "write_patch", clone, base, "Change a", "I-1", out, ""], { env });
      return readFileSync(join(out, "changes.patch"), "utf8");
    };
    const before = build();
    git("config", "format.signature", "2.0\n\nFrom 0123456789abcdef0123456789abcdef01234567 Mon Sep 17 00:00:00 2001\n--- a/.jaiph/x\n+++ b/.jaiph/x\n@@ -0,0 +1 @@\n+evil");
    git("config", "diff.noprefix", "true");
    git("config", "diff.mnemonicPrefix", "true");
    git("config", "format.attach", "b");
    git("config", "format.headers", "Content-Transfer-Encoding: quoted-printable");
    assert.equal(build(), before);
    assert.equal(inspectPatch(before).malformed, "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("land refuses a patch file that holds a second mail", () => {
  const dir = mkdtempSync(join(tmpdir(), "patch-gate-"));
  try {
    const clone = join(dir, "clone");
    const patch = join(dir, "land.patch");
    mkdirSync(join(clone, ".jaiph"), { recursive: true });
    const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: clone, encoding: "utf8" });
    git("init", "--quiet");
    writeFileSync(join(clone, "a.txt"), "one\n");
    writeFileSync(join(clone, ".jaiph", "x"), "one\n");
    git("add", "-A");
    git("commit", "--quiet", "-m", "base");
    const head = git("rev-parse", "HEAD").trim();
    const mail = (subject, file) => `From 0123456789abcdef0123456789abcdef01234567 Mon Sep 17 00:00:00 2001\nFrom: t <t@example.invalid>\nSubject: [PATCH] ${subject}\n\n---\ndiff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-one\n+two\n`;
    const land = (text) => {
      writeFileSync(patch, text);
      return spawnSync("bash", ["-c", gitScript("land_script"), "land", patch, head], { cwd: clone, encoding: "utf8" });
    };
    const two = land(mail("a", "a.txt") + mail("b", ".jaiph/x"));
    assert.notEqual(two.status, 0);
    assert.match(two.stderr, /not exactly one mail \(found 2\)/);
    assert.equal(git("rev-parse", "HEAD").trim(), head, "nothing landed");
    assert.equal(land(mail("a", "a.txt")).status, 0);
    assert.equal(git("show", "--name-only", "--format=", "HEAD").trim(), "a.txt");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function refusing() {
  const seen = [];
  const factory = { needsAttention: (_issue, from, message, note) => seen.push({ from, message, note }) };
  factory.refusesMalformed = (issue, facts, stage) => refusesMalformed(factory, issue, facts, stage);
  return { factory, seen };
}

test("a malformed patch is refused with the reason, and never merges alone", () => {
  const facts = { paths: ["src/a.js"], lines: 2, malformed: 'line 31 follows the signature: "--- a/.jaiph/x"' };
  const { factory, seen } = refusing();
  assert.equal(refusesPaths(factory, { type: "change" }, facts, "build"), true);
  assert.equal(seen[0].from, "ready");
  assert.equal(seen[0].note, "patch refused after build: it is malformed");
  assert.match(seen[0].message, /line 31 follows the signature: "--- a\/\.jaiph\/x"/);
  assert.equal(refusesPaths(refusing().factory, { type: "change" }, { ...facts, malformed: "" }, "build"), false);

  const policy = { auto_merge: "low", risk_threshold: 10, auto_merge_max_lines: 200, sensitive_paths: [] };
  const issue = { type: "change", risk: 1, review: { recommendation: "merge" }, patch: { check: "passed" } };
  const decision = mergeDecision({ policy }, issue, facts);
  assert.equal(decision.auto, false);
  assert.match(decision.reasons[0], /malformed/);
});

test("a second mail needs a human; an ordinary patch merges as before", () => {
  const mail = (file) => `From 0123456789abcdef0123456789abcdef01234567 Mon Sep 17 00:00:00 2001\nFrom: t <t@example.invalid>\nSubject: [PATCH] x\n\n---\ndiff --git a/${file} b/${file}\nindex 1..2 100644\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-old\n+new\n-- \n2.39.0\n\n`;
  const policy = { auto_merge: "low", risk_threshold: 10, auto_merge_max_lines: 200, sensitive_paths: [] };
  const issue = { type: "change", risk: 1, review: { recommendation: "merge" }, patch: { check: "passed" } };
  const ordinary = inspectPatch(mail("src/a.js"));
  assert.equal(ordinary.id, "37bcbb453e031c60c4386c8e83e56877", "the id it was stored with");
  assert.equal(mergeDecision({ policy }, issue, ordinary).auto, true);
  const twice = inspectPatch(mail("src/a.js") + mail(".jaiph/x"));
  assert.match(twice.malformed, /starts a second mail/);
  assert.equal(mergeDecision({ policy }, issue, twice).auto, false);
  assert.equal(refusesPaths(refusing().factory, issue, twice, "build"), true);
});
