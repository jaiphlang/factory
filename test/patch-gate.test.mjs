// The patch gate: what a build writes into changes.patch, and the refusal
// of a patch the control plane cannot read in full.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { inspectPatch } from "../server/core/patch.mjs";
import { mergeDecision, refusesMalformed, refusesPaths } from "../server/factory/settle.mjs";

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
