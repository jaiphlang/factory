import assert from "node:assert/strict";
import { test } from "node:test";

import { inspectPatch, sensitivePaths } from "./patch.mjs";

test("a patch is read as data: paths, size, and an id that survives a rebase", () => {
  const patch = (line) => `From abc Mon Sep 17 00:00:00 2001\nSubject: [PATCH] x\n\n---\n a.js | 2 +-\n\ndiff --git a/src/a.js b/src/a.js\nindex 1..2 100644\n--- a/src/a.js\n+++ b/src/a.js\n@@ -${line},2 +${line},2 @@\n ctx\n-old\n+new\n-- \n2.39.0\n`;
  const facts = inspectPatch(patch(1));
  assert.deepEqual(facts.paths, ["src/a.js"]);
  assert.deepEqual([facts.insertions, facts.deletions, facts.lines], [1, 1, 2]);
  assert.equal(inspectPatch(patch(40)).id, facts.id, "line numbers do not change the id");
  assert.notEqual(inspectPatch(patch(1).replace("+new", "+newer")).id, facts.id);
  const rename = inspectPatch("diff --git a/src/old.js b/.jaiph/new.jh\nrename from src/old.js\nrename to .jaiph/new.jh\n");
  assert.deepEqual(rename.paths, [".jaiph/new.jh", "src/old.js"], "both sides of a rename count");
});

test("sensitive paths are recognised, including your own prefixes", () => {
  assert.equal(sensitivePaths([".github/workflows/ci.yml", "src/a.js", "deploy/x.sh"], ["deploy/"]).length, 2);
});
