// The status payload lists the commits ahead of your checkout: the issue each
// landed, or the commit itself.

import assert from "node:assert/strict";
import { test } from "node:test";

import { aheadIssues, commitLabel, inFlight } from "../server/http/control.mjs";

test("every commit ahead is listed, newest first: the issue it landed, or the commit with its subject and label", () => {
  const repo = { aheadLog: () => [
    { sha: "c4", subject: "Revert \"Fix the footer\"" },
    { sha: "c3", subject: "Two" },
    { sha: "c2", subject: "Change settings: risk_threshold" },
    { sha: "c1", subject: "One" },
  ] };
  const issues = [
    { id: "I-0001", title: "One", commit: "c1" },
    { id: "I-0002", title: "Two", commit: "c3" },
    { id: "I-0003", title: "Old", commit: "c0" },
    { id: "I-0004", title: "Open" },
  ];
  assert.deepEqual(aheadIssues(repo, issues), [
    { commit: "c4", subject: "Revert \"Fix the footer\"", label: "Undo" },
    { id: "I-0002", title: "Two", commit: "c3" },
    { commit: "c2", subject: "Change settings: risk_threshold", label: "Settings" },
    { id: "I-0001", title: "One", commit: "c1" },
  ]);
  assert.deepEqual(aheadIssues({ aheadLog: () => [] }, issues), []);
});

test("a commit the factory made is labelled by its subject; any other has no label", () => {
  assert.equal(commitLabel("Change settings: check"), "Settings");
  assert.equal(commitLabel("Add the nightly schedule"), "Settings");
  assert.equal(commitLabel("Edit flows/steps/build.jh in the factory UI"), "Flows");
  assert.equal(commitLabel("Merge your main into the factory clone, conflicts resolved"), "Sync");
  assert.equal(commitLabel("Merge main into the factory clone"), "Sync");
  assert.equal(commitLabel('Revert "Add a footer"'), "Undo");
  assert.equal(commitLabel("Fix a typo by hand"), "");
});

test("in-flight entries carry the issue title; runs without an issue get none", () => {
  const runs = { keyForRunId: (id) => `k-${id}` };
  const active = [{ def: "build", issue: "I-0001", run_id: "a" }, { def: "nightly", schedule: "s1", run_id: "b" }];
  const [build, nightly] = inFlight(active, [{ id: "I-0001", title: "One" }], runs);
  assert.equal(build.title, "One");
  assert.equal(build.key, "k-a");
  assert.equal("title" in nightly, false);
});

