import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import {
  formatFileUpgrade,
  packUpgrade,
  previousInstallRoot,
  previousReleaseTag,
  recoverBaseBytes,
  REWIRE_LIMIT,
  sha256,
  threeWayMerge,
  wouldExceedClip,
} from "./workflow-upgrade-merge.mjs";

const dirs = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

test("three-way merge keeps ours and takes theirs when they do not conflict", () => {
  const base = Buffer.from("shared start\nshared end\n");
  const ours = Buffer.from("shared start\nmine\nshared end\n");
  const theirs = Buffer.from("shared start\nshared end\nshipped\n");
  const result = threeWayMerge(base, ours, theirs);
  assert.equal(result.merged, "shared start\nmine\nshared end\nshipped\n");
});

test("three-way merge reports a conflict instead of picking a side", () => {
  const result = threeWayMerge(Buffer.from("shared\n"), Buffer.from("mine\n"), Buffer.from("theirs\n"));
  assert.equal(result.error, undefined);
  assert.equal(result.conflict, true);
  assert.equal(result.conflicts, 1);
  assert.match(result.text, /<<<<<<</);
});

test("three-way merge keeps several conflict regions instead of failing", () => {
  const gap = Array.from({ length: 8 }, () => "keep").join("\n");
  const result = threeWayMerge(
    Buffer.from(`top\n${gap}\nbottom\n`),
    Buffer.from(`TOP\n${gap}\nBOTTOM\n`),
    Buffer.from(`top2\n${gap}\nbottom2\n`),
  );
  assert.equal(result.error, undefined);
  assert.equal(result.conflict, true);
  assert.equal(result.conflicts, 2);
  assert.equal((result.text.match(/<<<<<<</g) ?? []).length, 2);
});

test("recoverBaseBytes reads the previous install when the hash matches", () => {
  const root = mkdtempSync(join(tmpdir(), "wf-aside-"));
  dirs.push(root);
  const home = join(root, "factory");
  mkdirSync(home);
  const aside = previousInstallRoot(home);
  mkdirSync(join(aside, "flows"), { recursive: true });
  const bytes = Buffer.from("old shipped\n");
  writeFileSync(join(aside, "flows", "example.jh"), bytes);
  assert.equal(previousInstallRoot(home), join(root, ".factory-previous"));
  assert.deepEqual(recoverBaseBytes("flows/example.jh", sha256(bytes), { home }), bytes);
  assert.equal(recoverBaseBytes("flows/example.jh", sha256("other"), { home }), null);
});

test("previousReleaseTag picks the newest older tag", () => {
  assert.equal(previousReleaseTag(["v0.1.0", "v0.2.0", "v0.1.5"], "0.2.0"), "v0.1.5");
  assert.equal(previousReleaseTag(["v0.2.0"], "0.2.0"), null);
});

test("wouldExceedClip follows the rewire instruction limit", () => {
  assert.equal(wouldExceedClip("x".repeat(REWIRE_LIMIT)), false);
  assert.equal(wouldExceedClip("x".repeat(REWIRE_LIMIT + 1)), true);
});

function writtenFile(section) {
  const match = section.match(/(?:Write this file:|Append to this file:)\n\n(`{3,})\n([\s\S]*?)\n\1/);
  assert.ok(match, section.slice(0, 200));
  return `${match[2]}\n`;
}

test("a fence inside the file does not end the block", () => {
  const merged = "keep\n```\ninner\n```\nafter\n";
  const text = formatFileUpgrade({ label: "skills/ui-density/SKILL.md", kind: "merged", merged, upstreamDiff: "" });
  assert.match(text, /Write this file:\n\n````\n/);
  assert.equal(writtenFile(text), merged);
});

test("a merged file over the rewire limit uses the patch when that fits", () => {
  const merged = `${"p".repeat(REWIRE_LIMIT)}\n`;
  const patch = "diff --git a/flows/integrate.jh b/flows/integrate.jh\n@@ -1 +1 @@\n-p\n+shipped only\n";
  const upstream = "diff --git a/flows/integrate.jh b/flows/integrate.jh\n+shipped only\n";
  const sections = packUpgrade({
    label: "flows/integrate.jh",
    kind: "merged",
    merged,
    patch,
    upstreamDiff: upstream,
  }, REWIRE_LIMIT - 400);
  assert.equal(sections.length, 1);
  assert.ok(sections[0].length <= REWIRE_LIMIT - 400);
  assert.match(sections[0], /Apply this patch to the current file:/);
  assert.match(sections[0], /\+shipped only/);
  assert.equal(sections[0].includes("… (truncated)"), false);
  assert.equal(sections[0].includes("p".repeat(200)), false);
});

test("a write larger than the rewire limit is split until every piece fits", () => {
  const line = (i) => `L${String(i).padStart(4, "0")} ${"z".repeat(40)}`;
  const merged = `${Array.from({ length: 400 }, (_, i) => line(i)).join("\n")}\n`;
  const room = 8000;
  const sections = packUpgrade({
    label: "skills/ui-density/EVIDENCE.md",
    kind: "merged",
    merged,
    patch: `${"diff\n".repeat(room)}`,
    upstreamDiff: `upstream-marker\n${"u".repeat(room)}`,
  }, room);
  assert.ok(sections.length > 2, "one file becomes several issues when it cannot fit");
  assert.match(sections.join("\n"), /Append this part to the file/);
  for (const section of sections) {
    assert.ok(section.length <= room, `section is ${section.length}`);
    assert.equal(section.includes("… (truncated)"), false);
  }
  const writes = sections.map((section) => (/Write this file:|Append to this file:/.test(section) ? writtenFile(section) : "")).join("");
  assert.equal(writes, merged);
  const all = sections.join("\n");
  assert.match(all, /upstream-marker/);
  assert.match(all, /u{200}/);
});
