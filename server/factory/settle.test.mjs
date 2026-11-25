// An approved patch replayed on a newer base, through the real settle
// methods of the Factory and the real approve action: when its approval
// stands, and when it comes back to you.

import assert from "node:assert/strict";
import { test } from "node:test";

import { act } from "./actions.mjs";
import { Factory } from "./index.mjs";

const POLICY = { risk_threshold: 3, auto_merge: "off", auto_merge_max_lines: 200, sensitive_paths: [], max_review_fixes: 2, min_confidence: 7, min_quality: 7, rebuild_below_quality: 5 };

// One file's diff from its hunks, each [header, body].
const diff = (file, ...hunks) => `diff --git a/${file} b/${file}\nindex 1..2 100644\n--- a/${file}\n+++ b/${file}\n${hunks.map(([header, body]) => `${header}\n${body}`).join("")}`;
const BUILT = diff("src/a.js", ["@@ -10,7 +10,7 @@", " one\n two\n three\n-old\n+new\n four\n five\n six\n"]);
const OTHER = diff("src/b.js", ["@@ -1,3 +1,3 @@", " x\n-y\n+z\n w\n"]);

function factoryWith(issue) {
  const patches = new Map();
  let next = "";
  const store = {
    state: { policy: {}, active: [] },
    getIssue: (id) => (id === issue.id ? issue : null),
    saveIssue() {},
    listIssues: () => [],
    savePatch: (id, text) => patches.set(id, text),
    readPatch: (id) => patches.get(id) ?? null,
    say(target, by, kind, text) { target.thread.push({ by, kind, text }); },
    transition(target, to, by, note) {
      target.history.push({ from: target.state, to, by, note });
      target.state = to;
    },
  };
  const runs = {
    keyForRunId: (id) => id,
    artifactFile: () => ({ size: Buffer.byteLength(next) }),
    readArtifact: () => next,
  };
  const factory = new Factory({ config: { policy: POLICY }, store, workers: {}, runs });
  // The next run writes `text` as its changes.patch.
  factory.writes = (text) => { next = text; };
  return factory;
}

// Built, reviewed by the agent, merged into review, and approved by you;
// then the base moved and the merge step replays `replayed`.
async function approvedThenReplayed(built, replayed, merge = {}, approved = () => {}) {
  const issue = { id: "I-1", type: "change", state: "building", risk: 4, thread: [], history: [], runs: [], approved_patch_id: "", review_fixes: 0 };
  const factory = factoryWith(issue);
  factory.writes(built);
  factory.settleBuild(issue, { base_sha: "b1", check: "passed" }, { run_id: "r1" });
  issue.state = "reviewing";
  factory.settleReview(issue, { recommendation: "merge", summary: "s" }, { run_id: "r2" });
  issue.state = "merging";
  factory.settleMerge(issue, { base_sha: "b1", check: "passed", conflicts: "none", recommendation: "merge" }, { run_id: "r3" });
  assert.equal(issue.state, "review", "auto_merge is off: you decide");
  await act(factory, issue.id, "approve");
  assert.equal(issue.state, "approved");
  approved(issue);
  // The base moved: the tick sends it back to the merge step.
  issue.state = "merging";
  factory.writes(replayed);
  factory.settleMerge(issue, { base_sha: "b2", check: "passed", conflicts: "none", recommendation: "merge", ...merge }, { run_id: "r4" });
  return issue;
}

const last = (issue) => issue.history.at(-1).note;

test("only the lines around the hunk changed: your approval stands, and the history names the file", async () => {
  // Another landed patch edited the lines next to the hunk, and moved it down.
  const replayed = diff("src/a.js", ["@@ -14,7 +14,7 @@", " one\n TWO\n three\n-old\n+new\n four\n FIVE\n six\n"]) + OTHER;
  const issue = await approvedThenReplayed(BUILT + OTHER, replayed);
  assert.equal(issue.state, "approved");
  assert.equal(last(issue), "replayed on the new base; only surrounding code changed (files: src/a.js); your approval stands");
  assert.equal(issue.patch.base_sha, "b2", "what lands is the replay the check ran on");
  assert.ok(issue.approved_change_id);
});

test("a hunk split in two or two merged, with the same lines, keeps the approval", async () => {
  const merged = diff("src/a.js", ["@@ -1,9 +1,9 @@", " a\n-b\n+B\n c\n d\n e\n f\n g\n-h\n+H\n i\n"]);
  const split = diff("src/a.js", ["@@ -1,3 +1,3 @@", " a\n-b\n+B\n c\n"], ["@@ -20,3 +20,3 @@", " g\n-h\n+H\n i\n"]);
  assert.equal((await approvedThenReplayed(merged, split)).state, "approved");
  assert.equal((await approvedThenReplayed(split, merged)).state, "approved");
});

test("a changed added or removed line, path, mode or binary sends the patch back to review", async () => {
  const cases = {
    "an added line": BUILT.replace("+new", "+newer"),
    "a removed line": BUILT.replace("-old", "-older"),
    "the path": BUILT.replaceAll("src/a.js", "src/c.js"),
    "a mode change": `${BUILT}diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\n`,
    "a rename": BUILT.replace("diff --git a/src/a.js b/src/a.js\n", "diff --git a/src/a.js b/src/c.js\nsimilarity index 90%\nrename from src/a.js\nrename to src/c.js\n").replace("+++ b/src/a.js", "+++ b/src/c.js"),
    "a binary file": `${BUILT}diff --git a/img/a.png b/img/a.png\nindex 1..2 100644\nGIT binary patch\nliteral 3\nTcmZ?wbhEHb\n\n`,
  };
  for (const [name, replayed] of Object.entries(cases)) {
    const issue = await approvedThenReplayed(BUILT, replayed);
    assert.equal(issue.state, "review", name);
    assert.match(last(issue), /changed while it was replayed/, name);
    assert.equal(issue.approved_patch_id, "", name);
    assert.equal(issue.approved_change_id, "", name);
  }
});

test("a failing check on the new base never lands the patch", async () => {
  const replayed = diff("src/a.js", ["@@ -14,7 +14,7 @@", " one\n TWO\n three\n-old\n+new\n four\n five\n six\n"]);
  const issue = await approvedThenReplayed(BUILT, replayed, { check: "failed", recommendation: "reject" });
  assert.equal(issue.state, "review");
  assert.equal(last(issue), "the check command fails on the new base");
});

test("a replay an agent resolved keeps the approval only when its reviewer agrees", async () => {
  const replayed = diff("src/a.js", ["@@ -14,7 +14,7 @@", " one\n TWO\n three\n-old\n+new\n four\n five\n six\n"]);
  const agreed = await approvedThenReplayed(BUILT, replayed, { conflicts: "resolved", recommendation: "merge" });
  assert.equal(agreed.state, "approved");
  const doubted = await approvedThenReplayed(BUILT, replayed, { conflicts: "resolved", recommendation: "unsure" });
  assert.equal(doubted.state, "review");
  assert.match(last(doubted), /recommends "unsure"/);
});

test("an approval stored before change ids goes back to review as before", async () => {
  const replayed = diff("src/a.js", ["@@ -14,7 +14,7 @@", " one\n TWO\n three\n-old\n+new\n four\n five\n six\n"]);
  // An issue file written before change ids has no approved_change_id.
  const issue = await approvedThenReplayed(BUILT, replayed, {}, (approved) => delete approved.approved_change_id);
  assert.equal(issue.state, "review");
  assert.match(last(issue), /changed while it was replayed/);
});

test("an unchanged replay keeps the approval as before", async () => {
  const issue = await approvedThenReplayed(BUILT, BUILT.replace("@@ -10,7 +10,7 @@", "@@ -30,7 +30,7 @@"));
  assert.equal(issue.state, "approved");
  assert.equal(last(issue), "replayed on the new base unchanged; your approval stands");
});
