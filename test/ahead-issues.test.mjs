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

test("an in-flight entry waiting for a check slot carries the note; the others none", () => {
  const runs = { keyForRunId: (id) => `k-${id}` };
  const active = [{ def: "build", issue: "I-0001", run_id: "a" }, { def: "review_merge", issue: "I-0002", run_id: "b" }];
  const note = (entry) => (entry.run_id === "b" ? "waiting for a check slot: 2 of 2 in use by I-0003, I-0004" : "");
  const [build, merge] = inFlight(active, [], runs, note);
  assert.equal("note" in build, false);
  assert.equal(merge.note, "waiting for a check slot: 2 of 2 in use by I-0003, I-0004");
});
