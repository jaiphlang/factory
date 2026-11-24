import assert from "node:assert/strict";
import { test } from "node:test";

import { forbiddenForChange, forbiddenForFlows, inspectPatch, sensitivePaths, workflowPaths } from "./patch.mjs";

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

test("a binary payload is part of the id, up to the next file or the signature", () => {
  const text = "diff --git a/src/a.js b/src/a.js\nindex 1..2 100644\n--- a/src/a.js\n+++ b/src/a.js\n@@ -1 +1 @@\n-old\n+new\n";
  const binary = (data, index = "1111111..2222222") => `From abc Mon Sep 17 00:00:00 2001\nSubject: [PATCH] x\n\n---\n${text}diff --git a/img/logo.png b/img/logo.png\nindex ${index} 100644\nGIT binary patch\nliteral 12\n${data}\n\nliteral 10\nRcmZ?wbhEHbRA2xC2LJ$o0RR91\n\n-- \n2.39.0\n`;
  const facts = inspectPatch(binary("TcmZ?wbhEHbRA2xC2LJ$o0RR91"));
  assert.deepEqual([facts.insertions, facts.deletions], [1, 1], "binary lines are not counted");
  assert.deepEqual(facts.paths, ["img/logo.png", "src/a.js"]);
  assert.equal(inspectPatch(binary("TcmZ?wbhEHbRA2xC2LJ$o0RR91")).id, facts.id, "the same bytes keep the id");
  assert.equal(inspectPatch(binary("TcmZ?wbhEHbRA2xC2LJ$o0RR91", "3333333..4444444")).id, facts.id, "index lines are not hashed");
  assert.notEqual(inspectPatch(binary("TcmZ?wbhEHbRA2xC2LJ$o0RR92")).id, facts.id, "other bytes change the id");
  assert.equal(
    inspectPatch(binary("TcmZ?wbhEHbRA2xC2LJ$o0RR91").replace("2.39.0", "2.45.1\nliteral 3\nXYZ")).id,
    facts.id,
    "text after the signature is not payload",
  );
  // A text-only patch keeps the id it had before binary payloads were hashed.
  assert.equal(inspectPatch(text).id, "37bcbb453e031c60c4386c8e83e56877");
});

test("sensitive paths are recognised, including your own prefixes", () => {
  assert.equal(sensitivePaths([".github/workflows/ci.yml", "src/a.js", "deploy/x.sh"], ["deploy/"]).length, 2);
});

test("protected paths match in any case and Unicode form", () => {
  const cased = [".JAIPH/factory/flows/x.jh", ".Jaiph/factory/flows/x.jh", "\uFF0Ejaiph/x.jh", "\uFF0E\uFF2A\uFF21\uFF29\uFF30\uFF28/x.jh"];
  assert.deepEqual(forbiddenForChange([...cased, "src/jaiph.js", ".jaiphrc"]), cased);
  assert.deepEqual(forbiddenForChange([".JAIPH"]), [".JAIPH"]);
  assert.equal(sensitivePaths([".GITHUB/workflows/ci.yml", ".Jaiph/x", "DOCKERFILE", "src/jaiph.js"]).length, 3);
  assert.deepEqual(sensitivePaths(["Deploy/x.sh", "src/a.js"], ["deploy/"]), ["Deploy/x.sh (listed in policy.sensitive_paths)"]);
  assert.deepEqual(sensitivePaths(["deploy/x.sh"], ["DEPLOY/"]).length, 1);
  assert.deepEqual(workflowPaths([".JAIPH/factory/flows/x.jh", "FLOWS/a.jh", "src/jaiph.js"], ".jaiph/factory/flows"), [".JAIPH/factory/flows/x.jh"]);
  assert.deepEqual(workflowPaths(["FLOWS/a.jh"], "flows"), ["FLOWS/a.jh"]);
});

test("a workflow edit stays out of the runtime directories in any case", () => {
  assert.deepEqual(forbiddenForFlows([".jaiph/RUNS/x", ".jaiph/factory/STATE/ledger", ".jaiph/Tmp/a", ".JAIPH/factory/flows/x.jh", ".jaiph/factory/flows/x.jh"]),
    [".jaiph/RUNS/x", ".jaiph/factory/STATE/ledger", ".jaiph/Tmp/a", ".JAIPH/factory/flows/x.jh"]);
});

const hunk = (file, body, header = "@@ -1,3 +1,2 @@") => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n${header}\n${body}`;

test("a deleted \"- \" line does not end the hunk or hide what follows", () => {
  const trick = hunk("a.txt", " keep\n-- \n-gone\n+new\n", "@@ -1,3 +1,2 @@") + hunk("b.txt", "-one\n-two\n+x\n", "@@ -1,2 +1 @@");
  const plain = hunk("a.txt", " keep\n-x\n-gone\n+new\n", "@@ -1,3 +1,2 @@") + hunk("b.txt", "-one\n-two\n+x\n", "@@ -1,2 +1 @@");
  const cut = hunk("a.txt", " keep\n", "@@ -1,3 +1,2 @@");
  assert.equal(inspectPatch(trick).lines, 6);
  assert.equal(inspectPatch(trick).lines, inspectPatch(plain).lines);
  assert.notEqual(inspectPatch(trick).id, inspectPatch(cut).id);
  assert.deepEqual(inspectPatch(trick).paths, ["a.txt", "b.txt"]);
});

test("a format-patch trailer after the last hunk is ignored", () => {
  const text = hunk("a.txt", " keep\n-gone\n+new\n", "@@ -1,2 +1,2 @@") + "-- \n2.43.0\n\n";
  assert.equal(inspectPatch(text).lines, 2);
  assert.equal(inspectPatch(text).id, inspectPatch(text.replace("-- \n2.43.0\n\n", "")).id);
});

test("a \\ No newline marker does not use up the hunk counts", () => {
  const text = hunk("a.txt", "-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file\n", "@@ -1 +1 @@") + "-- \n2.43.0\n";
  assert.equal(inspectPatch(text).lines, 2);
});
