// A run past its time budget is cancelled, not retried, and its issue
// waits for a person with its partial work kept.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Repo, RunsReader } from "../workspace/index.mjs";
import { markCancelled } from "./cancel.mjs";
import { keepPartialWork, overBudget, stopOverBudget } from "./budget.mjs";
import { needsAttention } from "./settle.mjs";
import { authoredPatch } from "./submit.mjs";
import { watch } from "./watchdog.mjs";
import { updateInPlace } from "../core/recipe.mjs";

const T0 = Date.parse("2026-11-27T10:00:00Z");
const MINUTE = 60000;
const at = (minutes) => new Date(T0 + minutes * MINUTE).toISOString().replace(/\.\d+Z$/, "Z");

function setup({ def = "build", stage = "build", issueId = "I-0001", state = "building" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "budget-"));
  const cloneDir = join(root, "clone");
  mkdirSync(join(cloneDir, "flows", "lib"), { recursive: true });
  writeFileSync(join(cloneDir, "flows", "lib", "agents.jh"), 'const budget_build_minutes = "60"\nconst budget_rewire_minutes = "60"\nconst budget_audit_minutes = "30"\n');
  const runsDir = join(root, "runs");
  const run = join(runsDir, "2026-11-27", "10-00-00-factory.jh");
  mkdirSync(run, { recursive: true });
  // A step every minute: the run is busy, not stalled.
  const lines = [{ type: "RUN_START", def, source: "factory.jh", ts: at(0), run_id: "run-1" }];
  for (let minute = 0; minute <= 120; minute += 1) lines.push({ type: "STEP_START", ts: at(minute), name: "x" });
  writeFileSync(join(run, "run_summary.jsonl"), lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
  const issue = issueId ? { id: issueId, state, title: "t", thread: [], history: [], runs: [{ run_id: "run-1", status: "running" }] } : null;
  const cancelled = [];
  const active = [{ run_id: "run-1", def, ...(issue ? { issue: issue.id, stage } : { schedule: "docs" }), started_at: at(0), key: "2026-11-27~10-00-00-factory.jh" }];
  const store = {
    state: { active },
    listIssues: () => (issue ? [issue] : []),
    getIssue: (id) => (issue?.id === id ? issue : null),
    activity: [],
    logDispatch: (entry) => store.activity.push(entry),
    say: (target, by, kind, text) => target.thread.push({ by, kind, text }),
    saveState() {},
    saveIssue() {},
    update(ref, recipe, options) { const target = updateInPlace((id) => this.getIssue?.(id), ref, recipe, options); this.saveIssue?.(target); return target; },
    draft(ref) { return typeof ref === "string" ? this.getIssue?.(ref) : ref; },
    transition(target, to, by, note) {
      target.history.push({ from: target.state, to, by, note });
      target.state = to;
    },
    patches: {},
    savePatch: (id, text) => { store.patches[id] = text; },
    readPatch: (id) => store.patches[id] ?? null,
    removeActive(runId) {
      store.state.active = store.state.active.filter((entry) => entry.run_id !== runId);
    },
  };
  const factory = {
    config: { cloneDir, flowsRel: "flows", scratchDir: join(root, "scratch") },
    defParams: { build: ["id", "readings"], docs_parity: ["docs_paths", "readings"], import_github_issues: ["project"] },
    store,
    runs: new RunsReader(runsDir),
    policy: { stall_minutes: 600 },
    paused: false, lastError: "", flowsChanged: false, errorRun: null,
    workers: { current: () => [], byRun: () => ({ cancel: async (runId) => cancelled.push(runId) }), restarting: false },
    log() {}, setup: () => [], idleReason: () => null, laneBusy: () => false, repo: { needsSync: () => false }, syncProblem: () => "",
  };
  factory.repo = Object.assign(new Repo(factory.config), { needsSync: () => false });
  factory.authoredPatch = (target, text, stage, base) => authoredPatch(factory, target, text, stage, base);
  factory.needsAttention = (target, from, message, note) => needsAttention(factory, target, from, message, note);
  factory.overBudget = (entry, worked) => overBudget(factory, entry, worked);
  factory.markCancelled = (entry, who) => markCancelled(factory, entry, who);
  factory.stopOverBudget = (found) => stopOverBudget(factory, found);
  return { factory, issue, cancelled, root, run };
}

// A scratch clone the build left, with one changed and one new file.
function scratchWork(root, name) {
  const dir = join(root, "scratch", name);
  mkdirSync(dir, { recursive: true });
  const git = (...args) => execFileSync("git", ["-C", dir, ...args], { stdio: "ignore" });
  git("init", "-q");
  writeFileSync(join(dir, "a.txt"), "one\n");
  git("add", "a.txt");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base");
  writeFileSync(join(dir, "a.txt"), "two\n");
  writeFileSync(join(dir, "b.txt"), "new\n");
}

test("a build within its budget goes on", async () => {
  const { factory, issue, cancelled } = setup();
  await watch(factory, T0 + 59 * MINUTE);
  assert.deepEqual(cancelled, []);
  assert.equal(issue.state, "building");
});

test("a build past its budget is stopped, not retried, and waits for you with its partial work", async () => {
  const { factory, issue, cancelled, root, run } = setup();
  scratchWork(root, "build-I-0001");
  await watch(factory, T0 + 61 * MINUTE);
  assert.deepEqual(cancelled, ["run-1"]);
  assert.equal(issue.state, "attention", "waits for a person; nothing puts it back in line");
  assert.equal(issue.failed_from, "ready");
  assert.equal(issue.runs[0].status, "cancelled");
  assert.equal(factory.store.state.active.length, 0, "settling never sees the run, so it is never retried");
  assert.match(issue.error, /The build ran over its 60-minute budget, so the factory stopped it and did not retry\./);
  assert.match(issue.error, /partial-build-I-0001\.patch/);
  assert.match(issue.error, /budget_build_minutes in the workflows' lib\/agents\.jh/);
  assert.match(issue.history.at(-1).note, /over its 60-minute budget/);
  const patch = readFileSync(join(run, "artifacts", "partial-build-I-0001.patch"), "utf8");
  assert.match(patch, /^\+two$/m);
  assert.match(patch, /b\.txt/);
  await watch(factory, T0 + 62 * MINUTE);
  assert.deepEqual(cancelled, ["run-1"], "stopped once");
});

test("a container's partial work comes from its connector, not from this machine's scratch directory", async () => {
  const { factory, issue, cancelled, run } = setup();
  const diff = "diff --git a/b.txt b/b.txt\nnew file mode 100644\n--- /dev/null\n+++ b/b.txt\n@@ -0,0 +1 @@\n+from the container\n";
  const asked = [];
  factory.workers.byRun = () => ({
    cancel: async (runId) => cancelled.push(runId),
    connector: { partialWork: async (id) => { asked.push(id); return [{ name: "build-I-0001", base: "", diff }, { name: "../evil", base: "", diff }]; } },
  });
  await watch(factory, T0 + 61 * MINUTE);
  assert.deepEqual(asked, ["I-0001"]);
  assert.match(issue.error, /partial-build-I-0001\.patch/);
  assert.match(readFileSync(join(run, "artifacts", "partial-build-I-0001.patch"), "utf8"), /from the container/);
  assert.equal(existsSync(join(run, "artifacts", "partial-..", "evil.patch")), false, "a name that is not a plain file name is skipped");
});

test("a connector that cannot read the scratch clones leaves the run stopped, with no partial work", async () => {
  const { factory, issue, cancelled } = setup();
  factory.workers.byRun = () => ({ cancel: async (runId) => cancelled.push(runId), connector: { partialWork: async () => { throw new Error("docker is gone"); } } });
  await watch(factory, T0 + 61 * MINUTE);
  assert.equal(issue.state, "attention");
  assert.match(issue.error, /It left no partial work to keep\./);
});

test("with nothing in a scratch clone the reason says no partial work was kept", async () => {
  const { factory, issue } = setup();
  await watch(factory, T0 + 61 * MINUTE);
  assert.match(issue.error, /It left no partial work to keep\./);
});

test("a stage with no budget in agents.jh is never stopped for time", async () => {
  const { factory, cancelled } = setup({ def: "triage", stage: "triage", state: "triaging" });
  await watch(factory, T0 + 90 * MINUTE);
  assert.deepEqual(cancelled, []);
});

test("a scheduled script has no budget: it calls no agent", async () => {
  const { factory, cancelled } = setup({ def: "import_github_issues", issueId: null });
  await watch(factory, T0 + 90 * MINUTE);
  assert.deepEqual(cancelled, []);
});

test("a scheduled run that calls an agent has the audit budget: past it, it is cancelled and its schedule settles the failure", async () => {
  const { factory, cancelled } = setup({ def: "docs_parity", issueId: null });
  await watch(factory, T0 + 31 * MINUTE);
  assert.deepEqual(cancelled, ["run-1"]);
  assert.deepEqual(factory.store.state.active[0].cancelled_by, { caller: "budget", reason: "over its 30-minute budget" }, "left for settling, which records the schedule's failure");
  assert.match(factory.store.activity.at(-1).note, /docs_parity run run-1 ran over its 30-minute budget/);
  assert.ok(!existsSync(join(factory.config.scratchDir)));
});

// A clone of the factory's clone, the way a build opens its scratch clone.
// The clone has one commit; `earlier` replays work already committed on it,
// the way a requested-changes rebuild does.
function realScratch(root, name, { earlier = false } = {}) {
  const cloneDir = join(root, "clone");
  const git = (dir, ...args) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdio: "ignore" });
  if (!existsSync(join(cloneDir, ".git"))) {
    git(cloneDir, "init", "-q");
    writeFileSync(join(cloneDir, "a.txt"), "one\n");
    git(cloneDir, "add", "-A");
    git(cloneDir, "commit", "-qm", "base");
  }
  const dir = join(root, "scratch", name);
  mkdirSync(join(root, "scratch"), { recursive: true });
  git(root, "clone", "-q", "--shared", cloneDir, dir);
  if (earlier) {
    writeFileSync(join(dir, "earlier.txt"), "earlier work\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "earlier attempt");
  }
  writeFileSync(join(dir, "a.txt"), "two\n");
  return { cloneDir, dir };
}

const replay = (cloneDir, root, patch) => {
  const dir = join(root, "replay");
  execFileSync("git", ["clone", "-q", cloneDir, dir], { stdio: "ignore" });
  const file = join(root, "partial.patch");
  writeFileSync(file, patch);
  execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "am", "-q", "-3", file], { stdio: "ignore" });
  return dir;
};

test("a build stopped for time stores its partial work as the issue's previous attempt, one git am replays", async () => {
  const { factory, issue, root } = setup();
  const { cloneDir } = realScratch(root, "build-I-0001");
  await watch(factory, T0 + 61 * MINUTE);
  const stored = await factory.store.readPatch("I-0001");
  assert.match(stored, /^From [0-9a-f]{40} /, "a mail, not a plain diff");
  assert.equal(issue.patch.stage, "partial");
  assert.deepEqual(issue.patch.paths, ["a.txt"]);
  assert.match(issue.patch.base_sha, /^[0-9a-f]{40}$/);
  assert.equal(issue.patch.files, 1);
  assert.match(issue.error, /Retry to continue the build from its partial work, add a note, or reject the issue\./);
  assert.equal(readFileSync(join(replay(cloneDir, root, stored), "a.txt"), "utf8"), "two\n");
});

test("work replayed from an earlier attempt stays in the stored partial patch", async () => {
  const { factory, issue, root } = setup();
  const { cloneDir } = realScratch(root, "build-I-0001", { earlier: true });
  await watch(factory, T0 + 61 * MINUTE);
  assert.deepEqual(issue.patch.paths.sort(), ["a.txt", "earlier.txt"], "the earlier work and the new work, against the base");
  const dir = replay(cloneDir, root, await factory.store.readPatch("I-0001"));
  assert.equal(readFileSync(join(dir, "earlier.txt"), "utf8"), "earlier work\n");
  assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "two\n");
});

test("a rewire\'s partial work is stored under the workflows rules", async () => {
  const { factory, issue, root } = setup({ def: "rewire" });
  issue.type = "flows";
  const { dir } = realScratch(root, "flows-I-0001");
  mkdirSync(join(dir, ".jaiph"));
  writeFileSync(join(dir, ".jaiph", "x.jh"), "x\n");
  const entry = factory.store.state.active[0];
  assert.equal((await keepPartialWork(factory, entry, issue)).stored, false, "a.txt is not the workflows' to change");
  writeFileSync(join(dir, "a.txt"), "one\n");
  await watch(factory, T0 + 61 * MINUTE);
  assert.deepEqual(issue.patch.paths, [".jaiph/x.jh"]);
});

test("partial work that touches .jaiph/ on an ordinary issue is only an artifact", async () => {
  const { factory, issue, root, run } = setup();
  const { dir } = realScratch(root, "build-I-0001");
  mkdirSync(join(dir, ".jaiph"));
  writeFileSync(join(dir, ".jaiph", "x.jh"), "x\n");
  await watch(factory, T0 + 61 * MINUTE);
  assert.equal(issue.patch, undefined);
  assert.equal(await factory.store.readPatch("I-0001"), null);
  assert.ok(existsSync(join(run, "artifacts", "partial-build-I-0001.patch")));
  assert.match(issue.error, /Retry to run the build again/);
  assert.doesNotMatch(issue.error, /partial work\b(?! is kept)/);
});

test("partial work over the size limit is not stored", async () => {
  const { factory, root } = setup();
  realScratch(root, "build-I-0002");
  const entry = { run_id: "run-1", def: "build", stage: "build", key: "2026-11-27~10-00-00-factory.jh" };
  const issue = { id: "I-0002", title: "t", type: "change" };
  assert.equal((await keepPartialWork(factory, entry, issue, { limit: 50 })).stored, false);
  assert.equal(issue.patch, undefined);
});

test("a patch git would not write is not stored", async () => {
  const { factory, issue, root } = setup();
  realScratch(root, "build-I-0001");
  factory.repo.squashDiffs = () => ({ text: "not a mail\n", stat: [] });
  await watch(factory, T0 + 61 * MINUTE);
  assert.equal(issue.patch, undefined);
  assert.equal(await factory.store.readPatch("I-0001"), null);
  assert.match(issue.error, /Retry to run the build again/);
});

test("integrate has budget_integrate_minutes for each check a batch may run, and its settling decides the batch", async () => {
  const { factory, cancelled } = setup({ def: "integrate", stage: "check", state: "merging" });
  writeFileSync(join(factory.config.cloneDir, "flows", "lib", "agents.jh"), 'const budget_integrate_minutes = "45"\n');
  const lone = { run_id: "run-1", def: "integrate", batch: ["I-0001"] };
  assert.equal(overBudget(factory, lone, 44 * MINUTE), null);
  assert.deepEqual(overBudget(factory, lone, 46 * MINUTE), { entry: lone, minutes: 45 });
  const four = { run_id: "run-1", def: "integrate", batch: ["I-1", "I-2", "I-3", "I-4"] };
  assert.equal(overBudget(factory, four, 130 * MINUTE), null, "a batch of 4 may check 3 times: the batch, then a bisect of 2 levels");
  assert.equal(overBudget(factory, four, 136 * MINUTE).minutes, 135);

  const entry = factory.store.state.active[0];
  Object.assign(entry, { batch: ["I-0001"], issue: "I-0001" });
  await stopOverBudget(factory, [{ entry, minutes: 45 }]);
  assert.deepEqual(cancelled, ["run-1"]);
  assert.equal(entry.cancelled_by.caller, "budget");
  assert.equal(factory.store.state.active.length, 1, "the run settles as Integrate, which puts its members where they go");
  assert.equal(factory.store.getIssue("I-0001").state, "merging");
});
