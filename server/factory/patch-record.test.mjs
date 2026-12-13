// recordPatch keeps check_reason with not_run so the board and reviewer
// can show why Build ran no tests.

import assert from "node:assert/strict";
import { test } from "node:test";

import { recordPatch } from "./patch-record.mjs";

const facts = { paths: ["a.js"], insertions: 1, deletions: 0, id: "p1", change: "c1" };

test("not_run keeps the selector reason on the patch", async () => {
  const issue = { id: "I-1" };
  const factory = { store: { savePatch: async () => {} } };
  const reason = "the full check runs in Integrate (package.json changed)";
  await recordPatch(factory, issue, "diff --git a/a.js b/a.js\n", facts, {
    stage: "built",
    base_sha: "abc",
    check: "not_run",
    check_reason: reason,
    run_id: "r1",
    bytes: 20,
  });
  assert.equal(issue.patch.check, "not_run");
  assert.equal(issue.patch.check_reason, reason);
});

test("passed does not store an empty check_reason", async () => {
  const issue = { id: "I-2" };
  const factory = { store: { savePatch: async () => {} } };
  await recordPatch(factory, issue, "diff --git a/a.js b/a.js\n", facts, {
    stage: "built",
    base_sha: "abc",
    check: "passed",
    check_reason: "",
    run_id: "r1",
    bytes: 20,
  });
  assert.equal(issue.patch.check, "passed");
  assert.equal(Object.hasOwn(issue.patch, "check_reason"), false);
});
