// Privacy hygiene: no local paths in tracked files, and the secret scan stays
// wired to the full history with a narrow allowlist and pinned actions.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(join(root, p), "utf8");
const tracked = () => execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);

test("no tracked file contains a /Users/ path", () => {
  const bad = [];
  for (const f of tracked()) {
    if (f === "test/hygiene.test.mjs") continue;
    let text;
    try { text = read(f); } catch { continue; }
    if (text.includes("\0")) continue;
    if (/\/Users\/[A-Za-z0-9._-]+/.test(text)) bad.push(f);
  }
  assert.deepEqual(bad, []);
});

test("the secret scan covers full history and pins its actions by SHA", () => {
  const wf = read(".github/workflows/secret-scan.yml");
  assert.match(wf, /fetch-depth:\s*0/);
  const uses = [...wf.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1]);
  assert.ok(uses.length >= 1);
  assert.match(wf, /--log-opts="--all"/);
  assert.match(wf, /schedule:/);
  assert.match(wf, /workflow_dispatch:/);
  assert.match(wf, /scripts\/install-gitleaks\.sh/);
  for (const u of uses) assert.match(u, /@[0-9a-f]{40}$/, u);
});

test("the gitleaks allowlists are narrow: global ones name no files, rule ones name exact files and values", () => {
  const cfg = read(".gitleaks.toml");
  assert.doesNotMatch(cfg, /\.\*/);
  // Each allowlist block: from its header to the next header.
  const blocks = cfg.split(/^(?=\[\[)/m).filter((block) => /^\[\[(rules\.)?allowlists\]\]/.test(block));
  assert.ok(blocks.length >= 3);
  for (const block of blocks) {
    const scoped = /^paths = /m.test(block);
    if (block.startsWith("[[allowlists]]")) {
      // A global entry with paths skips the whole file under `gitleaks dir`.
      assert.ok(!scoped, `a global allowlist names files:\n${block}`);
      continue;
    }
    if (!scoped) continue;
    assert.match(block, /condition = "AND"/);
    // Values hold `]`, so read the '''...''' strings after each key.
    const after = (key, end) => block.slice(block.indexOf(`${key} = [`), end ? block.indexOf(`${end} = [`) : undefined).match(/'''[^']*'''/g);
    const paths = block.indexOf("paths = [") < block.indexOf("regexes = [") ? after("paths", "regexes") : after("paths");
    for (const path of paths) assert.match(path, /^'''[\w./\\-]+'''$/, `not an exact file: ${path}`);
    const values = block.indexOf("regexes = [") > block.indexOf("paths = [") ? after("regexes") : after("regexes", "paths");
    for (const value of values) assert.match(value, /^'''\^.*\$'''$/, `not an anchored value: ${value}`);
  }
});
