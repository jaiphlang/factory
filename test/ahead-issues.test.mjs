// The status payload names the issues behind the commits ahead of your checkout.

import assert from "node:assert/strict";
import { test } from "node:test";

import { aheadIssues } from "../server/http/control.mjs";

test("ahead commits map to the issues they landed; others add nothing", () => {
  const repo = { aheadCommits: () => ["c3", "c2", "c1"] };
  const issues = [
    { id: "I-0001", title: "One", commit: "c1" },
    { id: "I-0002", title: "Two", commit: "c3" },
    { id: "I-0003", title: "Old", commit: "c0" },
    { id: "I-0004", title: "Open" },
  ];
  assert.deepEqual(aheadIssues(repo, issues), [{ id: "I-0002", title: "Two" }, { id: "I-0001", title: "One" }]);
  assert.deepEqual(aheadIssues({ aheadCommits: () => [] }, issues), []);
});
