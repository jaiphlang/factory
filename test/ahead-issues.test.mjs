// The status payload names the issues behind the commits ahead of your checkout.

import assert from "node:assert/strict";
import { test } from "node:test";

import { aheadIssues, inFlight } from "../server/http/control.mjs";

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

test("in-flight entries carry the issue title; runs without an issue get none", () => {
  const runs = { keyForRunId: (id) => `k-${id}` };
  const active = [{ def: "build", issue: "I-0001", run_id: "a" }, { def: "nightly", schedule: "s1", run_id: "b" }];
  const [build, nightly] = inFlight(active, [{ id: "I-0001", title: "One" }], runs);
  assert.equal(build.title, "One");
  assert.equal(build.key, "k-a");
  assert.equal("title" in nightly, false);
});
