// An approved patch replayed on a newer base, through the real settle
// methods of the Factory and the real approve action: when its approval
// stands, and when it comes back to you.

import assert from "node:assert/strict";
import { test } from "node:test";

import { act } from "./actions.mjs";
import { mergeDecision } from "./gates.mjs";
import { Factory } from "./index.mjs";
import { splitIssue } from "./intake.mjs";
import { referencedIssues } from "./stages.mjs";

const POLICY = { risk_threshold: 3, auto_land: "off", auto_land_max_lines: 200, sensitive_paths: [], max_review_fixes: 2, min_confidence: 7, min_quality: 7, rebuild_below_quality: 5 };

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
// then the base moved and the check replays `replayed`.
async function approvedThenReplayed(built, replayed, merge = {}, approved = () => {}) {
  const issue = { id: "I-1", type: "change", state: "building", risk: 4, thread: [], history: [], runs: [], approved_patch_id: "", review_fixes: 0 };
  const factory = factoryWith(issue);
  factory.writes(built);
  factory.settleBuild(issue, { base_sha: "b1", check: "passed" }, { run_id: "r1" });
  issue.state = "reviewing";
  factory.settleReview(issue, { recommendation: "merge", summary: "s" }, { run_id: "r2" });
  issue.state = "merging";
  factory.settleMerge(issue, { base_sha: "b1", check: "passed", conflicts: "none", recommendation: "merge" }, { run_id: "r3" });
  assert.equal(issue.state, "review", "auto_land is off: you decide");
  await act(factory, issue.id, "approve");
  assert.equal(issue.state, "approved");
  approved(issue);
  // The base moved: the tick sends it back to the check.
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
    assert.equal(issue.state, "built", name);
    assert.match(last(issue), /changed while it was replayed/, name);
    assert.equal(issue.approved_patch_id, "", name);
    assert.equal(issue.approved_change_id, "", name);
  }
});

test("a failing check on the new base never lands the patch", async () => {
  const replayed = diff("src/a.js", ["@@ -14,7 +14,7 @@", " one\n TWO\n three\n-old\n+new\n four\n five\n six\n"]);
  const issue = await approvedThenReplayed(BUILT, replayed, { check: "failed", recommendation: "reject" });
  assert.equal(issue.state, "ready");
  assert.match(last(issue), /the check fails on this patch; sent back to build/);
  assert.equal(issue.approved_patch_id, "");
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

const AUTO_POLICY = { risk_threshold: 3, auto_land: "low", auto_land_max_lines: 200, sensitive_paths: [] };
const SMALL = { lines: 4, paths: ["src/a.js"] };
const AUDIT_REASON = /it was filed by the security_audit audit, and audit findings need a human to approve the patch/;

// A low-risk, reviewed, small, non-sensitive patch: it merges by itself
// unless the issue's origin holds it.
const ready = (fields) => ({ id: "I-0001", type: "change", risk: 1, external: null, untrusted: "", audited: "", review: { recommendation: "merge" }, patch: { check: "passed" }, ...fields });
const decide = (issue) => mergeDecision({ policy: AUTO_POLICY }, issue, SMALL);

test("a patch for an audit finding always waits for a human", () => {
  const decision = decide(ready({ source: "audit:security_audit" }));
  assert.equal(decision.auto, false);
  assert.equal(decision.reasons.length, 1);
  assert.match(decision.reasons[0], AUDIT_REASON);
  assert.equal(decide(ready({ source: "audit:improvement_audit" })).auto, false, "any audit, not only the known ones");
});

test("the same patch from a human merges, and untrusted input still waits", () => {
  assert.deepEqual(decide(ready({ source: "human" })), { auto: true, reasons: [] });
  const external = decide(ready({ source: "import:github", external: { type: "github", author: "mallory", trusted: false } }));
  assert.equal(external.auto, false);
  assert.match(external.reasons.join(), /not in the import schedule's trusted_authors/);
});

test("issues derived from an audit finding keep the gate", () => {
  const derived = decide(ready({ id: "I-0005", source: "human", audited: "I-0001" }));
  assert.equal(derived.auto, false);
  assert.match(derived.reasons.join(), /includes input from I-0001, which an audit filed, and audit findings need a human/);
});

function splitFactory(existing) {
  const created = [];
  const factory = {
    policy: AUTO_POLICY,
    planGate: () => "plan_review",
    dependency: () => "",
    store: {
      say: () => {},
      transition: (issue, to) => { issue.state = to; },
      saveIssue: () => {},
      getIssue: (id) => existing.find((issue) => issue.id === id) ?? null,
      createIssue: (fields) => {
        const made = { ...fields, id: `I-00${10 + created.length}`, thread: [] };
        created.push(made);
        return made;
      },
    },
  };
  return { factory, created };
}

test("splitting or folding an audit finding carries its origin, so the patch still waits", () => {
  const target = { id: "I-0002", source: "human", title: "older", body: "", untrusted: "", audited: "", thread: [] };
  const { factory, created } = splitFactory([target]);
  const finding = { id: "I-0001", source: "audit:security_audit", state: "triaging", title: "finding", body: "", priority: "medium", external: null, untrusted: "", audited: "" };
  const plan = "### Goal\nFix it.";
  splitIssue(factory, finding, [{ title: "part", plan, summary: "s" }, { title: "folded", plan, summary: "s", existing: "I-0002" }]);
  assert.equal(created[0].audited, "I-0001");
  assert.equal(target.audited, "I-0001");
  // The folded issue was filed by a human: only the carried origin holds it.
  assert.deepEqual(decide(ready({ ...target, risk: 1 })).reasons, ["it includes input from I-0001, which an audit filed, and audit findings need a human to approve the patch"]);
  assert.match(decide(ready({ ...created[0], risk: 1 })).reasons.join(), AUDIT_REASON);
});

test("referencing an audit finding marks the issue that references it", () => {
  const finding = { id: "I-0001", title: "finding", state: "queued", source: "audit:docs_parity", body: "", plan: "", external: null, untrusted: "", audited: "" };
  const issue = { id: "I-0003", source: "human", body: "Like I-0001.", feedback: "", plan: "", thread: [], untrusted: "", audited: "" };
  referencedIssues({ store: { getIssue: (id) => (id === finding.id ? finding : null) } }, issue);
  assert.equal(issue.audited, "I-0001");
  assert.equal(issue.untrusted, "", "an audit finding is not untrusted input");
  assert.equal(decide(ready(issue)).auto, false);
});
