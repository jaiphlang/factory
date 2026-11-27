// A run past its time budget is cancelled, not retried, and its issue
// waits for a person with its partial work kept.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { RunsReader } from "../workspace/index.mjs";
import { overBudget, stopOverBudget } from "./budget.mjs";
import { needsAttention } from "./settle.mjs";
import { watch } from "./watchdog.mjs";

const T0 = Date.parse("2026-11-27T10:00:00Z");
const MINUTE = 60000;
const at = (minutes) => new Date(T0 + minutes * MINUTE).toISOString().replace(/\.\d+Z$/, "Z");

function setup({ def = "build", stage = "build", issueId = "I-0001", state = "building", slotWaits = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), "budget-"));
  const cloneDir = join(root, "clone");
  mkdirSync(join(cloneDir, "flows", "lib"), { recursive: true });
  writeFileSync(join(cloneDir, "flows", "lib", "agents.jh"), 'const budget_build_minutes = "60"\nconst budget_audit_minutes = "30"\n');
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
    transition(target, to, by, note) {
      target.history.push({ from: target.state, to, by, note });
      target.state = to;
    },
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
    slots: slotWaits ? { waitNote: (_key, now) => (slotWaits(now) ? "waiting for a check slot: 2 of 2 in use" : "") } : null,
    log() {}, setup: () => [], idleReason: () => null, laneBusy: () => false, repo: { needsSync: () => false }, syncProblem: () => "",
  };
  factory.needsAttention = (target, from, message, note) => needsAttention(factory, target, from, message, note);
  factory.overBudget = (entry, worked) => overBudget(factory, entry, worked);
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

test("with nothing in a scratch clone the reason says no partial work was kept", async () => {
  const { factory, issue } = setup();
  await watch(factory, T0 + 61 * MINUTE);
  assert.match(issue.error, /It left no partial work to keep\./);
});

test("a wait for a check slot does not count against the budget", async () => {
  // Waiting for a slot from minute 30 to 50.
  const { factory, issue, cancelled } = setup({ slotWaits: (now) => now >= T0 + 30 * MINUTE && now <= T0 + 50 * MINUTE });
  for (let minute = 0; minute <= 75; minute += 1) await watch(factory, T0 + minute * MINUTE);
  assert.deepEqual(cancelled, [], "75 minutes less 20 waiting is under 60");
  await watch(factory, T0 + 81 * MINUTE);
  assert.deepEqual(cancelled, ["run-1"]);
  assert.equal(issue.state, "attention");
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
  assert.equal(factory.store.state.active[0].cancelled_by, "budget", "left for settling, which records the schedule's failure");
  assert.match(factory.store.activity.at(-1).note, /docs_parity run run-1 ran over its 30-minute budget/);
  assert.ok(!existsSync(join(factory.config.scratchDir)));
});
