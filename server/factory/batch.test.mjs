// Checking waiting patches as a batch (batch.mjs): which patches share a
// check, what happens when it passes, fails or conflicts, how batch members
// land one after another, and that check_batch 1 merges each alone.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { mergeDecision } from "./gates.mjs";
import { landOrReview, settleMerge } from "./check-settle.mjs";
import { fillSlots, waitingWork } from "./slots.mjs";
import { mergeable } from "./stages.mjs";
import { sendBack } from "./verdicts.mjs";
import { batchToMerge, nextToLand, settleBatchRun, startBatch } from "./batch.mjs";

// A reviewed patch. `approved` marks a stale approved replay: its approval
// holds the patch id its replay keeps unless the test changes it.
const reviewed = (id, { approved = false, ...extra } = {}) => ({
  id, title: id, state: "reviewed", priority: "medium", risk: 2, runs: [], history: [], thread: [],
  review: { recommendation: "merge", verdict_reason: "", summary: "", notes: "", highlights: [] },
  patch: { base_sha: "h-old", id: `p-${id}`, change_id: `c-${id}`, check: "passed", paths: [`${id}.md`] },
  approved_patch_id: approved ? `p-${id}` : "", approved_change_id: approved ? `c-${id}` : "",
  ...extra,
});

// Just enough of the factory. The clone's commits have trees named after
// the patches applied ("t0+I-1+I-2"); each batch run's result comes from
// `verdict(ids)`, which says what conflicts and whether the check fails.
function batchFactory(issues, { size = 5, fixes = 2, replays = () => true, replayed = (id) => ({ id: `p-${id}`, change: `c-${id}` }) } = {}) {
  const dispatched = [];
  const activity = [];
  const landed = [];
  const trees = new Map([["h0", "t0"]]);
  const facts = new Map();
  const factory = {
    head: "h0",
    check: "npm test",
    config: {},
    policy: { check_batch: size, max_review_fixes: fixes, risk_threshold: 3, auto_land: "low", auto_land_max_lines: 200, sensitive_paths: [], rebuild_below_quality: 5, min_confidence: 7, min_quality: 7 },
    repo: { head: () => factory.head, treeOf: (commit) => trees.get(commit) ?? "" },
    store: {
      state: { active: [] },
      getIssue: (id) => issues.find((issue) => issue.id === id),
      readPatch: () => "From x\n",
      saveIssue() {},
      say: (issue, by, kind, text) => issue.thread.push({ by, kind, text }),
      transition(issue, state, by, note) {
        issue.history.push({ from: issue.state, to: state, by, note });
        issue.state = state;
      },
      logDispatch: (entry) => activity.push(entry.note),
    },
    waitingFor: () => null,
    replaysOnHead: (issue) => replays(issue),
    handoff: (issue) => `/handoff/${issue.id}.patch`,
    async dispatch(def, args, link) {
      const run = { run_id: `run-${dispatched.length + 1}` };
      dispatched.push({ def, args, link, run_id: run.run_id });
      return run;
    },
    parseResult: (run) => run.result,
    takePatch(issue, run, result, stage, artifact) {
      const found = facts.get(`${run.run_id}/${artifact}`);
      issue.patch = { stage, base_sha: result.base_sha, check: result.check, id: found.id, change_id: found.change, paths: [`${issue.id}.md`] };
      return { ...found, paths: issue.patch.paths, lines: 1 };
    },
    refusesPaths: () => false,
    scoreReview() {},
    needsAttention(issue, from, message, note) {
      issue.error = message;
      factory.store.transition(issue, "attention", "factory", note);
    },
    failIssue(issue, stage, message) {
      factory.needsAttention(issue, "reviewed", message, `${stage} failed`);
    },
  };
  factory.mergeable = (list) => mergeable(factory, list);
  factory.mergeDecision = (issue, found) => mergeDecision(factory, issue, found);
  factory.sendBack = (issue) => sendBack(factory, issue);
  factory.settleMerge = (issue, result, run, artifact) => settleMerge(factory, issue, result, run, artifact);
  factory.landOrReview = (issue, facts) => landOrReview(factory, issue, facts);
  factory.startBatch = (members, search) => startBatch(factory, members, search);

  // Finishes every batch run started, as check_batch would.
  async function finish(verdict) {
    for (let index = 0; index < dispatched.length; index += 1) {
      const call = dispatched[index];
      if (call.done) continue;
      call.done = true;
      const ids = call.args.ids.split("\n");
      const { conflicts = [], fails = false, failure = "check", output = "1 test failed" } = verdict(ids);
      const applied = [];
      let tree = trees.get(factory.head);
      for (const id of ids.filter((item) => !conflicts.includes(item))) {
        applied.push({ id, base_sha: applied.length ? `scratch-${tree}` : factory.head, base_tree: tree, files: "1", insertions: "1", deletions: "0" });
        facts.set(`${call.run_id}/${id}.patch`, replayed(id));
        tree = `${tree}+${id}`;
      }
      const result = { base_sha: factory.head, applied, conflicts, check: fails ? "failed" : "passed", failure: fails ? failure : "", output: fails ? output : "", check_seconds: "252" };
      await settleBatchRun(factory, { run_id: call.run_id, def: call.def, ...call.link }, { run_id: call.run_id, result }, "succeeded", "");
    }
  }

  // Lands what nextToLand offers until nothing is approved, as the lane does.
  function landAll() {
    for (let next = nextToLand(factory, issues); next; next = nextToLand(factory, issues)) {
      if (next.stale) {
        factory.store.transition(next.stale, "reviewed", "factory", "the base moved since review; replaying the patch");
        continue;
      }
      const issue = next.land;
      assert.equal(issue.patch.base_sha, factory.head, `${issue.id} lands on the head it names`);
      const tree = `${trees.get(factory.head)}+${issue.id}`;
      factory.head = `L-${issue.id}`;
      trees.set(factory.head, tree);
      issue.state = "done";
      landed.push(issue.id);
    }
  }

  return { factory, dispatched, activity, landed, trees, finish, landAll };
}

const checks = (dispatched) => dispatched.filter((call) => call.def === "check_batch").map((call) => call.args.ids.split("\n").join(" "));

test("a batch of 3 clean approved patches runs the check once and lands all of them, in order", async () => {
  const issues = ["I-1", "I-2", "I-3"].map((id) => reviewed(id, { approved: true }));
  const { factory, dispatched, activity, landed, trees, finish, landAll } = batchFactory(issues);
  const members = batchToMerge(factory, issues, factory.mergeable(issues)[0]);
  assert.deepEqual(members.map((issue) => issue.id), ["I-1", "I-2", "I-3"]);
  await startBatch(factory, members);
  assert.deepEqual(dispatched[0].args, { ids: "I-1\nI-2\nI-3", patches: "/handoff/I-1.patch\n/handoff/I-2.patch\n/handoff/I-3.patch", check_cmd: "npm test" });
  assert.equal(dispatched[0].link.lane, true, "a batch holds the lane");
  assert.deepEqual(issues[0].runs.map((run) => run.label), ["check (batch of 3)"]);
  await finish(() => ({}));
  assert.deepEqual(checks(dispatched), ["I-1 I-2 I-3"], "one check for the three");
  assert.deepEqual(issues.map((issue) => issue.state), ["approved", "approved", "approved"]);
  assert.ok(issues.every((issue) => /unchanged; your approval stands/.test(issue.history.at(-1).note)));
  landAll();
  assert.deepEqual(landed, ["I-1", "I-2", "I-3"]);
  assert.equal(trees.get(factory.head), "t0+I-1+I-2+I-3", "what landed is the tree that was checked");
  assert.deepEqual(activity, ["checked a batch of 3 (I-1, I-2, I-3) in 4m 12s: passed"]);
});

test("a later batch member waits for the one before it, and goes back for a replay when that one does not land", async () => {
  const issues = ["I-1", "I-2"].map((id) => reviewed(id, { approved: true }));
  const { factory, finish } = batchFactory(issues);
  await startBatch(factory, batchToMerge(factory, issues, issues[0]));
  await finish(() => ({}));
  // I-1 is still approved and not landed: I-2 waits behind it.
  assert.deepEqual(nextToLand(factory, issues), { land: issues[0] });
  issues[0].state = "attention";
  assert.deepEqual(nextToLand(factory, issues), { stale: issues[1] }, "its checked tree can no longer land");
});

test("a batch with one failing patch finds it by bisection, sends it back to build with the output even when approved, and lands the others", async () => {
  const issues = ["I-1", "I-2", "I-3"].map((id) => reviewed(id, { approved: true }));
  const { factory, dispatched, activity, landed, finish, landAll } = batchFactory(issues);
  await startBatch(factory, batchToMerge(factory, issues, issues[0]));
  await finish((ids) => ({ fails: ids.includes("I-3"), output: "not ok 7 - I-3 breaks the footer" }));
  assert.deepEqual(checks(dispatched), ["I-1 I-2 I-3", "I-1", "I-1 I-2"], "cumulative prefixes only");
  const [one, two, three] = issues;
  assert.equal(three.state, "ready");
  assert.equal(three.approved_patch_id, "", "a failing check is an agent's to fix, not yours to approve");
  assert.match(three.feedback, /The check command fails once this patch is replayed on the current commit after I-1, I-2/);
  assert.match(three.feedback, /not ok 7 - I-3 breaks the footer/);
  assert.match(three.history.at(-1).note, /the check fails on this patch in a batch; sent back to build \(round 1 of 2\)/);
  assert.deepEqual([one.state, two.state], ["approved", "approved"]);
  assert.equal(one.patch.check, "passed");
  landAll();
  assert.deepEqual(landed, ["I-1", "I-2"]);
  assert.deepEqual(activity, [
    "checked a batch of 3 (I-1, I-2, I-3) in 4m 12s: failed (check)",
    "checked a batch of 1 (I-1) in 4m 12s: passed",
    "checked a batch of 2 (I-1, I-2) in 4m 12s: passed",
    "bisection found I-3 failing the check; I-1, I-2 passed",
  ]);
});

test("bisection leaves the patches after the failing one waiting for the lane, and sends an unapproved one back to build too", async () => {
  const issues = ["I-1", "I-2", "I-3", "I-4"].map((id) => reviewed(id));
  const { factory, dispatched, finish } = batchFactory(issues);
  await startBatch(factory, batchToMerge(factory, issues, issues[0]));
  await finish((ids) => ({ fails: ids.includes("I-2") }));
  assert.deepEqual(checks(dispatched), ["I-1 I-2 I-3 I-4", "I-1 I-2", "I-1"]);
  assert.deepEqual(issues.map((issue) => issue.state), ["approved", "ready", "reviewed", "reviewed"], "I-1 passes the gates; I-3 and I-4 wait");
  assert.equal(issues[2].patch.id, "p-I-3", "a waiting patch keeps its own patch");
});

test("past max_review_fixes a patch that fails in a batch waits for you as a failure", async () => {
  const issues = [reviewed("I-1", { review_fixes: 2 }), reviewed("I-2")];
  const { factory, finish } = batchFactory(issues);
  await startBatch(factory, batchToMerge(factory, issues, issues[0]));
  await finish((ids) => ({ fails: ids.includes("I-1") }));
  assert.equal(issues[0].state, "attention");
  assert.match(issues[0].error, /fails once this patch is replayed/);
  assert.equal(issues[1].state, "reviewed");
});

test("the contract check on the batch tree sends a breaking patch back to build, naming the def", async () => {
  const issues = ["I-1", "I-2"].map((id) => reviewed(id, { approved: true }));
  const { factory, activity, finish } = batchFactory(issues);
  await startBatch(factory, batchToMerge(factory, issues, issues[0]));
  const problem = "factory.jh breaks the running factory's contract:\n- land: parameters changed from (id, patch, base_sha, kind) to (id, patch, base_sha, kind, author); the running factory still calls the old ones";
  await finish((ids) => (ids.includes("I-2") ? { fails: true, failure: "contract", output: problem } : {}));
  assert.equal(issues[1].state, "ready");
  assert.match(issues[1].feedback, /land: parameters changed from \(id, patch, base_sha, kind\) to \(id, patch, base_sha, kind, author\)/);
  assert.match(issues[1].feedback, /add a new optional def instead/);
  assert.match(issues[1].history.at(-1).note, /the patch breaks the contract in a batch; sent back to build/);
  assert.equal(issues[0].state, "approved");
  assert.equal(activity[0], "checked a batch of 2 (I-1, I-2) in 4m 12s: failed (contract)");
});

test("the batch check runs the contract check landing uses, on the combined tree", () => {
  const source = readFileSync(new URL("../../flows/steps/batch.jh", import.meta.url), "utf8");
  const run = source.slice(source.indexOf("export def run("));
  assert.match(source, /^import "\.\.\/lib\/contract\.jh" as contract$/m);
  assert.ok(run.indexOf("contract.broken_in(dir, base,") > run.indexOf("tests.run_check("), "after the check, on the tree it checked");
});

test("a changed replay of an approved patch still comes back to you, and never lands", async () => {
  const issues = ["I-1", "I-2"].map((id) => reviewed(id, { approved: true }));
  const { factory, landed, finish, landAll } = batchFactory(issues, { replayed: (id) => (id === "I-1" ? { id: "p-new", change: "c-new" } : { id: `p-${id}`, change: `c-${id}` }) });
  await startBatch(factory, batchToMerge(factory, issues, issues[0]));
  await finish(() => ({}));
  assert.equal(issues[0].state, "review");
  assert.match(issues[0].history.at(-1).note, /changed while it was replayed on a newer base/);
  assert.equal(issues[1].state, "approved");
  landAll();
  assert.deepEqual(landed, [], "I-2 was checked on top of I-1, which waits for you");
  assert.equal(issues[1].state, "approved", "waiting for a person does not send the next patch back to the check");
  assert.equal(issues[1].history.some((entry) => /base moved/.test(entry.note)), false);
});

test("a patch that conflicts with the ones before it falls out of the batch to the single path", async () => {
  const issues = ["I-1", "I-2", "I-3"].map((id) => reviewed(id, { approved: true }));
  const { factory, activity, landed, finish, landAll } = batchFactory(issues);
  await startBatch(factory, batchToMerge(factory, issues, issues[0]));
  await finish(() => ({ conflicts: ["I-2"] }));
  assert.equal(issues[1].state, "reviewed");
  assert.equal(issues[1].batch_conflict, "p-I-2");
  assert.match(issues[1].thread.at(-1).text, /conflicts with I-1, I-3 in a batch, so it left the batch and takes the check alone/);
  assert.match(activity[0], /^checked a batch of 2 \(I-1, I-3\) in 4m 12s: passed; I-2 conflicted and left the batch$/);
  landAll();
  assert.deepEqual(landed, ["I-1", "I-3"]);
  // Alone in the lane now: it is merged by itself, never in a batch again.
  issues.push(reviewed("I-4", { approved: true }));
  assert.equal(factory.mergeable(issues)[0], issues[1]);
  assert.equal(batchToMerge(factory, issues, issues[1]), null);
});

test("a patch rebased off the lane joins a batch unchecked, and the batch's check is what lets it land", async () => {
  const rebased = reviewed("I-2", { approved: true, rebased: { base: "h0" } });
  rebased.patch = { ...rebased.patch, base_sha: "h0", check: "not run" };
  const issues = [reviewed("I-1", { approved: true }), rebased, reviewed("I-3", { approved: true, rebasing: "run-7" })];
  const { factory, landed, finish, landAll } = batchFactory(issues);
  factory.waitsForRebase = (issue) => Boolean(issue.rebasing);
  const members = batchToMerge(factory, issues, factory.mergeable(issues)[0]);
  assert.deepEqual(members.map((issue) => issue.id), ["I-1", "I-2"], "never one still being rebased");
  await startBatch(factory, members);
  await finish(() => ({}));
  assert.equal(rebased.patch.check, "passed");
  landAll();
  assert.deepEqual(landed, ["I-1", "I-2"]);
});

test("a batch holds only patches that replay cleanly, keeps approved replays apart and first, and leaves out submitted patches and workflow edits", () => {
  const issues = [
    reviewed("I-1"), reviewed("I-2", { approved: true, priority: "low" }), reviewed("I-3", { approved: true }),
    reviewed("I-4", { approved: true, type: "patch" }), reviewed("I-5", { approved: true, type: "flows" }),
    reviewed("I-6", { approved: true }), reviewed("I-7", { approved: true, rebasing: "run-1" }), reviewed("I-8"),
  ];
  const { factory } = batchFactory(issues, { replays: (issue) => issue.id !== "I-6" });
  factory.waitsForRebase = (issue) => Boolean(issue.rebasing);
  const first = factory.mergeable(issues)[0];
  assert.equal(first.id, "I-3");
  assert.deepEqual(batchToMerge(factory, issues, first).map((issue) => issue.id), ["I-3", "I-2"]);
  issues.splice(1, 1);
  assert.equal(batchToMerge(factory, issues, factory.mergeable(issues)[0]), null, "one approved replay alone is merged alone");
  for (const issue of issues) issue.approved_patch_id = "";
  assert.deepEqual(batchToMerge(factory, issues.filter((issue) => !issue.type), issues[0]).map((issue) => issue.id), ["I-1", "I-3", "I-8"]);
});

test("check_batch caps the batch, and 1 merges each patch alone, as before batches", async () => {
  const issues = ["I-1", "I-2", "I-3"].map((id) => reviewed(id));
  assert.equal(batchToMerge(batchFactory(issues, { size: 2 }).factory, issues, issues[0]).length, 2);
  const { factory } = batchFactory(issues, { size: 1 });
  assert.equal(batchToMerge(factory, issues, issues[0]), null);
  factory.batchToMerge = (list, first) => batchToMerge(factory, list, first);
  const started = [];
  Object.assign(factory, {
    config: { maxConcurrent: 4 },
    policy: { ...factory.policy, max_parallel_builds: 1 },
    budget: () => ({ exhausted: false }),
    laneBusy: () => false,
    refusesSubmitted: () => false,
    needsRebase: () => false,
    schedules: () => [],
    async startStage(stage, issue) {
      started.push(`${stage} ${issue.id}`);
      issue.state = "merging";
    },
    async startBatch() {
      throw new Error("no batch with check_batch 1");
    },
  });
  const [toCheck] = waitingWork(factory, issues, { ready: true, toCheck: issues[0] });
  assert.equal(toCheck.batch, null);
  await fillSlots(factory, issues, { ready: true, toCheck: issues[0] });
  assert.deepEqual(started, ["check I-1"]);
});

test("without the check_batch def, or after a batch could not run on this head, each patch merges alone", async () => {
  const issues = ["I-1", "I-2"].map((id) => reviewed(id));
  const { factory, activity, dispatched } = batchFactory(issues);
  factory.defParams = { review_merge: [] };
  assert.equal(batchToMerge(factory, issues, issues[0]), null);
  factory.defParams = {};
  await startBatch(factory, batchToMerge(factory, issues, issues[0]));
  const call = dispatched[0];
  await settleBatchRun(factory, { run_id: call.run_id, def: call.def, ...call.link }, { run_id: call.run_id, result_text: "" }, "failed", "jaiph: no such def");
  assert.match(activity[0], /^could not check a batch of 2 \(I-1, I-2\) \(failed\): jaiph: no such def; each patch merges alone until the next landing$/);
  assert.deepEqual(issues.map((issue) => issue.state), ["reviewed", "reviewed"]);
  assert.equal(batchToMerge(factory, issues, issues[0]), null);
  factory.head = "h1";
  assert.equal(batchToMerge(factory, issues, issues[0]).length, 2, "tried again after the next landing");
});

test("a patch that changed while its batch ran stops the batch; nothing about the others changes", async () => {
  const issues = ["I-1", "I-2"].map((id) => reviewed(id, { approved: true }));
  const { factory, activity, finish } = batchFactory(issues);
  await startBatch(factory, batchToMerge(factory, issues, issues[0]));
  issues[1].state = "ready";
  await finish(() => ({}));
  assert.equal(issues[0].state, "reviewed");
  assert.match(activity[0], /^stopped checking a batch of 2 \(I-1, I-2\): I-2 changed meanwhile/);
});

test("a batch that cannot start leaves the patch the lane would take to merge alone", async () => {
  const issues = ["I-1", "I-2"].map((id) => reviewed(id));
  const { factory } = batchFactory(issues);
  const logged = [];
  Object.assign(factory, {
    config: { maxConcurrent: 4 },
    policy: { ...factory.policy, max_parallel_builds: 1 },
    budget: () => ({ exhausted: false }),
    laneBusy: () => false,
    refusesSubmitted: () => false,
    needsRebase: () => false,
    schedules: () => [],
    log: (line) => logged.push(line),
    batchToMerge: (list, first) => batchToMerge(factory, list, first),
    async startBatch() {
      throw new Error("the agent worker cannot run check_batch now");
    },
  });
  await fillSlots(factory, issues, { ready: true, toCheck: issues[0] });
  assert.match(logged[0], /^could not start a batch check: the agent worker cannot run check_batch now; each patch merges alone until the next landing$/);
  assert.equal(waitingWork(factory, issues, { ready: true, toCheck: issues[0] })[0].batch, null);
});

test("a batch of patches with no review is checked once, then each waits for its own review", async () => {
  const bare = (id) => ({
    id, title: id, state: "reviewed", priority: "medium", risk: 2, runs: [], history: [], thread: [],
    review: null,
    patch: { base_sha: "h-old", id: `p-${id}`, change_id: `c-${id}`, check: "passed", paths: [`${id}.md`] },
    approved_patch_id: "", approved_change_id: "",
  });
  const issues = ["I-1", "I-2", "I-3"].map(bare);
  const { factory, dispatched, finish } = batchFactory(issues);
  await startBatch(factory, batchToMerge(factory, issues, issues[0]));
  await finish(() => ({}));
  assert.deepEqual(checks(dispatched), ["I-1 I-2 I-3"], "one check for the three");
  assert.deepEqual(issues.map((issue) => issue.state), ["built", "built", "built"]);
  assert.deepEqual(issues.map((issue) => issue.patch.batch.after), ["", "I-1", "I-2"]);
  assert.ok(issues.every((issue) => /waiting for agent review/.test(issue.history.at(-1).note)));

  // The first is still in agent review; the second has been approved. The
  // slot picker must not send the second back to the check.
  issues[0].state = "reviewing";
  issues[1].state = "approved";
  const work = waitingWork(factory, issues, { ready: true, toCheck: factory.mergeable(issues)[0] ?? null });
  assert.equal(work.some((item) => item.stage === "check"), false);
  assert.equal(work.find((item) => item.issue === issues[2])?.stage, "review");
  assert.equal(nextToLand(factory, issues), null);
  assert.equal(issues[1].state, "approved");
  assert.equal(issues[1].history.some((entry) => /base moved|left the batch/.test(entry.note)), false);

  issues[0].state = "ready";
  assert.deepEqual(nextToLand(factory, issues), { stale: issues[1] }, "a review that asks for changes leaves the batch");
});
