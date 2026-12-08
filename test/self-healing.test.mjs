// What keeps the factory going without a person: a crash is followed by a
// clean stop and a restart, a hung tick restarts the factory, a hung git is
// killed, a stale lock in the clone is cleared, and an issue that cannot
// start no longer holds the line.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { ActionError, LedgerConflict } from "../server/core/errors.mjs";
import { runGit } from "../server/core/git.mjs";
import { STALE_LOCK_MS, clearStaleLocks } from "../server/factory/clone-locks.mjs";
import { GIVE_UP_MS, pausedStarts, pruneStartFailures, sharedStartFailure, startFailed, startSucceeded } from "../server/factory/start-failures.mjs";
import { hungText, tickGuard } from "../server/factory/tick-guard.mjs";
import { CRASH_EXIT, HEALTHY_MS, MAX_QUICK_CRASHES, installCrashHandler, restartPlan, takeCrashNote, writeCrashNote } from "../server/workspace/crash.mjs";
import { Repo } from "../server/workspace/index.mjs";

const MINUTE = 60_000;

// ---- crashes ------------------------------------------------------------------

test("an error nothing caught stops the factory, leaves a note and exits with CRASH_EXIT; a second error does not stop it twice", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "crash-"));
  const target = new EventEmitter();
  const lines = [];
  let stops = 0;
  const exited = new Promise((done) => {
    installCrashHandler({ stateDir, target, stop: async () => { stops += 1; }, log: (line) => lines.push(line), exit: done });
  });
  target.emit("unhandledRejection", new Error("socket hang up\nat somewhere"));
  target.emit("uncaughtException", new Error("second"));
  assert.equal(await exited, CRASH_EXIT);
  assert.equal(stops, 1);
  assert.equal(lines.length, 2, "both errors are printed");
  const note = takeCrashNote(stateDir);
  assert.match(note.reason, /^a crash \(unhandled promise rejection\): socket hang up$/);
  assert.equal(takeCrashNote(stateDir), null, "read once");
});

test("a stop that hangs after a crash does not keep the factory from exiting", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "crash-"));
  const target = new EventEmitter();
  const exited = new Promise((done) => {
    installCrashHandler({ stateDir, target, stop: () => new Promise(() => {}), log() {}, exit: done, graceMs: 20 });
  });
  target.emit("uncaughtException", new Error("boom"));
  assert.equal(await exited, CRASH_EXIT);
});

test("the launcher starts a crashed factory again, with a growing pause; not one that failed at its first start, not after a stop, not forever", () => {
  assert.deepEqual(restartPlan({ code: 0, ranMs: 10 * MINUTE, first: false }), { restart: false }, "a clean exit is passed on");
  assert.equal(restartPlan({ code: 2, ranMs: 500, first: true }).restart, false, "a setting to fix: its error is on the terminal");
  assert.deepEqual(restartPlan({ code: CRASH_EXIT, ranMs: 3 * 60 * MINUTE, first: true, quick: 0 }), { restart: true, quick: 0, pauseMs: 1000 });
  assert.equal(restartPlan({ code: null, signal: "SIGKILL", ranMs: HEALTHY_MS, first: false }).restart, true, "killed, by the kernel say");
  let quick = 0;
  const pauses = [];
  for (;;) {
    const plan = restartPlan({ code: 1, ranMs: 2000, first: false, quick });
    if (!plan.restart) {
      assert.match(plan.reason, new RegExp(`crashed ${MAX_QUICK_CRASHES} times in a row`));
      break;
    }
    pauses.push(plan.pauseMs);
    quick = plan.quick;
  }
  assert.deepEqual(pauses, [2000, 4000, 8000, 16000]);
  assert.equal(restartPlan({ code: 1, ranMs: 2 * HEALTHY_MS, first: false, quick: 4 }).quick, 0, "a healthy run starts the count again");
});

test("a crash note survives a restart and an unreadable one is dropped", () => {
  const stateDir = mkdtempSync(join(tmpdir(), "crash-"));
  writeCrashNote(stateDir, "the tick hung for 15 minutes while starting work", new Date("2026-12-05T10:00:00Z"));
  assert.deepEqual(takeCrashNote(stateDir), { at: "2026-12-05T10:00:00.000Z", reason: "the tick hung for 15 minutes while starting work" });
  writeFileSync(join(stateDir, "crash.json"), "{not json");
  assert.equal(takeCrashNote(stateDir), null);
  assert.equal(existsSync(join(stateDir, "crash.json")), false);
});

// ---- a hung tick ----------------------------------------------------------------

test("the guard reports a tick that stays the same tick past the limit, once, with its step", () => {
  const factory = { ticking: false, tickCount: 0, tickStep: "" };
  const guard = tickGuard(factory, { limit: 3 * MINUTE, every: MINUTE });
  assert.equal(guard.check(), null);
  // Ticks that end are never hung, however many there are.
  for (let n = 1; n <= 5; n += 1) {
    Object.assign(factory, { ticking: true, tickCount: n, tickStep: "starting work" });
    assert.equal(guard.check(), null);
  }
  assert.equal(guard.check(), null);
  assert.equal(guard.check(), null);
  const hung = guard.check();
  assert.deepEqual(hung, { ran: 3 * MINUTE, step: "starting work" });
  assert.equal(hungText(hung), "the tick hung for 3 minutes while starting work");
  assert.equal(guard.check(), null, "told once");
});

// ---- git ------------------------------------------------------------------------

test("a git that hangs is killed past the timeout, with a sentence that says so", () => {
  const dir = mkdtempSync(join(tmpdir(), "git-timeout-"));
  execFileSync("git", ["init", "-q", dir]);
  const started = Date.now();
  assert.throws(() => runGit(["-c", "alias.slow=!sleep 5", "slow"], { cwd: dir, stdio: "ignore", timeout: 300 }), /git slow took longer than 0 s and was stopped \(FACTORY_GIT_TIMEOUT_MS\)/);
  assert.ok(Date.now() - started < 4000);
});

test("the factory's git takes no optional lock: a status beside a write does not refresh the index", () => {
  const dir = mkdtempSync(join(tmpdir(), "git-locks-"));
  execFileSync("git", ["init", "-q", dir]);
  const env = runGit(["var", "GIT_EDITOR"], { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_EDITOR: "true" } });
  assert.equal(env.trim(), "true", "the caller's environment is kept");
  const seen = runGit(["-c", "alias.env=!env", "env"], { cwd: dir, encoding: "utf8" });
  assert.match(seen, /^GIT_OPTIONAL_LOCKS=0$/m);
  assert.match(seen, /^GIT_TERMINAL_PROMPT=0$/m);
});

test("the startup selfcheck's status takes no index lock, so it cannot fail a save beside it", () => {
  const shipped = readFileSync(new URL("../flows/support/runtime.jh", import.meta.url), "utf8");
  const stub = readFileSync(new URL("./fixtures/stub-flows/stub.py", import.meta.url), "utf8");
  assert.match(shipped, /"git", "--no-optional-locks", "status", "--porcelain", "--untracked-files=no"/);
  assert.match(stub, /"git", "-C", WS, "--no-optional-locks", "status", "--porcelain", "--untracked-files=no"/);
});

// ---- stale locks in the clone ---------------------------------------------------

function cloneWithLock(ageMs) {
  const root = mkdtempSync(join(tmpdir(), "clone-lock-"));
  const cloneDir = join(root, "clone");
  mkdirSync(cloneDir);
  execFileSync("git", ["init", "-q", "-b", "main", cloneDir]);
  const lock = join(cloneDir, ".git", "index.lock");
  writeFileSync(lock, "");
  const when = (Date.now() - ageMs) / 1000;
  utimesSync(lock, when, when);
  const repo = new Repo({ cloneDir }, () => {});
  repo.branch = "main";
  const activity = [];
  const lines = [];
  const factory = { repo, config: { cloneDir }, store: { state: { active: [] }, logDispatch: async (entry) => activity.push(entry) }, log: (line) => lines.push(line) };
  return { factory, lock, activity, lines };
}

test("a lock in the clone that no run holds is removed once it is old, with a line in Activity", async () => {
  const fresh = cloneWithLock(10_000);
  assert.deepEqual(await clearStaleLocks(fresh.factory), [], "a git may be writing right now");
  assert.ok(existsSync(fresh.lock));
  const old = cloneWithLock(STALE_LOCK_MS + 10_000);
  assert.deepEqual(await clearStaleLocks(old.factory), ["index.lock"]);
  assert.equal(existsSync(old.lock), false);
  assert.match(old.activity[0].note, /removed a stale \.git\/index\.lock from the factory's clone/);
  assert.equal(old.activity[0].kind, "watchdog");
});

test("a lock is left alone while a run that writes the clone is in flight", async () => {
  const { factory, lock } = cloneWithLock(STALE_LOCK_MS + 10_000);
  factory.store.state.active.push({ run_id: "r", def: "sync" });
  assert.deepEqual(await clearStaleLocks(factory), []);
  assert.ok(existsSync(lock));
});

test("at start, before any run is alive, every lock in the clone goes, however new", () => {
  const { factory, lock } = cloneWithLock(0);
  const lines = [];
  factory.repo.log = (line) => lines.push(line);
  factory.repo.abortInterrupted();
  assert.equal(existsSync(lock), false);
  assert.match(lines[0], /removed a lock a stopped git left in the factory's clone: \.git\/index\.lock/);
});

// ---- starts that fail -----------------------------------------------------------

function startWorld(issues) {
  const byId = new Map(issues.map((issue) => [issue.id, issue]));
  const parked = [];
  const factory = {
    store: { getIssue: (id) => byId.get(id) ?? null },
    log() {},
    async needsAttention(issue, from, message, note) {
      parked.push({ id: issue.id, from, message, note });
      issue.state = "attention";
    },
  };
  return { factory, parked };
}

test("an issue that cannot start waits a growing pause, and goes to a person when it alone keeps failing", async () => {
  const issue = { id: "I-1", state: "ready" };
  const { factory, parked } = startWorld([issue]);
  const t0 = Date.parse("2026-12-05T10:00:00Z");
  const error = new ActionError("the plan file for I-1 is missing");
  assert.equal(await startFailed(factory, "build", issue, error, t0), false);
  assert.deepEqual(pausedStarts(factory, t0 + 1000), ["build:I-1"]);
  assert.deepEqual(pausedStarts(factory, t0 + 16_000), [], "tried again after 15 s");
  assert.equal(await startFailed(factory, "build", issue, error, t0 + 16_000), false);
  assert.deepEqual(pausedStarts(factory, t0 + 40_000), ["build:I-1"], "then after 30 s");
  assert.equal(await startFailed(factory, "build", issue, error, t0 + 50_000), false, "three tries, but not yet five minutes");
  assert.equal(await startFailed(factory, "build", issue, error, t0 + GIVE_UP_MS), true);
  assert.equal(parked[0].from, "ready");
  assert.match(parked[0].message, /could not start the build of this issue: the plan file for I-1 is missing\. It tried 4 times over 5 minutes and no other issue fails this way/);
  assert.equal(parked[0].note, "could not start build");
  assert.deepEqual(pausedStarts(factory, t0 + GIVE_UP_MS), []);
});

test("an error several issues fail to start with is the factory's: nobody is parked, and it is reported", async () => {
  const issues = [{ id: "I-1", state: "queued" }, { id: "I-2", state: "queued" }];
  const { factory, parked } = startWorld(issues);
  const t0 = Date.parse("2026-12-05T10:00:00Z");
  for (let minute = 0; minute <= 10; minute += 1) {
    await startFailed(factory, "triage", issues[0], new Error(`connect ECONNREFUSED 127.0.0.1:${4000 + minute}`), t0 + minute * MINUTE);
    await startFailed(factory, "triage", issues[1], new Error(`connect ECONNREFUSED 127.0.0.1:${5000 + minute}`), t0 + minute * MINUTE);
  }
  assert.deepEqual(parked, []);
  assert.match(sharedStartFailure(factory), /ECONNREFUSED/);
  startSucceeded(factory, "triage", issues[0]);
  issues[1].state = "rejected";
  pruneStartFailures(factory, issues);
  assert.equal(sharedStartFailure(factory), null, "a start that worked, or an issue that moved on, is forgotten");
});

test("an issue that moved on between the choice and the claim is no failure", async () => {
  const issue = { id: "I-1", state: "ready" };
  const { factory } = startWorld([issue]);
  assert.equal(await startFailed(factory, "build", issue, new LedgerConflict("I-1 changed")), false);
  assert.deepEqual(pausedStarts(factory), []);
});

// ---- a worker a killed factory left running ----------------------------------

test("at start, a jaiph serve a killed factory left on this state directory is stopped; one on another factory's is not", async () => {
  const { spawnSync } = await import("node:child_process");
  const { stopLeftoverServes } = await import("../server/workers/drain.mjs");
  const root = mkdtempSync(join(tmpdir(), "leftover-"));
  const stateDir = join(root, "state");
  // Detached through a shell that exits, so the process is no child of this one.
  const orphan = (dir) => Number(spawnSync("sh", ["-c", `node -e "setInterval(() => {}, 1000)" jaiph serve --workspace ${dir}/clone >/dev/null 2>&1 & echo $!`], { encoding: "utf8" }).stdout.trim());
  const ours = orphan(stateDir);
  const theirs = orphan(`${stateDir}2`);
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  try {
    for (let n = 0; n < 50 && !(alive(ours) && alive(theirs)); n += 1) await new Promise((done) => setTimeout(done, 20));
    const lines = [];
    const stopped = await stopLeftoverServes({ config: { stateDir }, log: (line) => lines.push(line) }, { waitMs: 3000 });
    assert.deepEqual(stopped, [ours]);
    assert.match(lines.join("\n"), /stopping 1 worker process\(es\) a factory that did not stop cleanly left running/);
    for (let n = 0; n < 50 && alive(ours); n += 1) await new Promise((done) => setTimeout(done, 20));
    assert.equal(alive(ours), false);
    assert.equal(alive(theirs), true, "a state directory that only starts the same is another factory's");
  } finally {
    for (const pid of [ours, theirs]) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
  }
});
