// The clone's newer factory code: detected, cleared by a restart onto it,
// and pulled and restarted by itself only when that is safe.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Repo } from "../workspace/repo.mjs";
import { drivePull, pullIntoWorkspace } from "./clone.mjs";
import { autoBlocker, codeDrift, codeStatus, draining, driveUpdate, noteRunningCode, pullAndRestart } from "./drift.mjs";

const git = (cwd, ...argv) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...argv], { cwd, encoding: "utf8" }).trim();

function commit(dir, path, text) {
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), text);
  git(dir, "add", "-A");
  git(dir, "commit", "--quiet", "-m", `change ${path}`);
}

// The factory runs from your checkout (home is the workspace); the clone
// is a real clone of it. The methods drift.mjs calls are the real ones
// where they only read git, and stand-ins for runs.
function setup({ supervised = true } = {}) {
  const workspace = mkdtempSync(join(tmpdir(), "drift-work-"));
  git(workspace, "init", "--quiet", "--initial-branch", "main");
  commit(workspace, "server/main.mjs", "v1\n");
  const cloneDir = join(mkdtempSync(join(tmpdir(), "drift-clone-")), "clone");
  git(workspace, "clone", "--quiet", workspace, cloneDir);
  const config = { home: workspace, workspace, cloneDir, supervised };
  const repo = Object.assign(new Repo(config), { branch: "main" });
  const factory = {
    config,
    repo,
    baseBranch: "main",
    paused: false,
    policy: { auto_update: true },
    store: { state: { active: [], pull: null }, saveState() {} },
    workers: { problems: () => [] },
    restarts: 0,
    log() {},
    syncProblem: () => "",
    conflictIssue: () => null,
    pullIntoWorkspace() { pullIntoWorkspace(factory); },
    async prepareRestart() {},
    onRestart() { factory.restarts += 1; },
  };
  noteRunningCode(factory);
  return { factory, workspace, cloneDir };
}

// What the pull_into run does, settled.
function pulled(factory, workspace) {
  git(workspace, "pull", "--quiet", "--ff-only", factory.config.cloneDir, "main");
  factory.store.state.pull = { at: "", ok: true, error: "" };
}

test("drift is the clone's commits to the factory's own code, and a restart onto them clears it", () => {
  const { factory, workspace, cloneDir } = setup();
  assert.deepEqual(codeDrift(factory), []);
  commit(cloneDir, "README.md", "docs only\n");
  assert.deepEqual(codeDrift(factory), [], "a change outside server/, web/, docker/, contract.json and bin/ is not drift");
  commit(cloneDir, "server/main.mjs", "v2\n");
  commit(cloneDir, "contract.json", "{}\n");
  assert.deepEqual(codeDrift(factory).map((entry) => entry.subject), ["change contract.json", "change server/main.mjs"]);
  const status = codeStatus(factory);
  assert.equal(status.behind_count, 2);
  assert.equal(status.workflows, factory.repo.head());

  // Pulled but not restarted: this process still runs the old code.
  pulled(factory, workspace);
  assert.equal(codeDrift(factory).length, 2);
  // The new process starts from the pulled commit.
  noteRunningCode(factory);
  assert.deepEqual(codeDrift(factory), []);
});

test("no drift when the factory does not run from the checkout it works on", () => {
  const { factory, cloneDir } = setup();
  factory.config.home = mkdtempSync(join(tmpdir(), "drift-home-"));
  noteRunningCode(factory);
  commit(cloneDir, "server/main.mjs", "v2\n");
  assert.deepEqual(codeDrift(factory), []);
  assert.equal(codeStatus(factory), null);
});

test("it pulls and restarts by itself only when the checkout is clean, on its branch, supervised and free of conflicts", async () => {
  const unsupervised = setup({ supervised: false });
  commit(unsupervised.cloneDir, "server/main.mjs", "v2\n");
  assert.match(autoBlocker(unsupervised.factory), /FACTORY_SUPERVISED/);
  await driveUpdate(unsupervised.factory);
  assert.ok(!unsupervised.factory.update);

  const { factory, workspace, cloneDir } = setup();
  commit(cloneDir, "server/main.mjs", "v2\n");
  writeFileSync(join(workspace, "server/main.mjs"), "edited\n");
  assert.equal(autoBlocker(factory), "your checkout has uncommitted changes");
  git(workspace, "checkout", "--quiet", "--", "server/main.mjs");
  git(workspace, "checkout", "--quiet", "-b", "topic");
  assert.equal(autoBlocker(factory), "your checkout is not on main");
  git(workspace, "checkout", "--quiet", "main");
  factory.conflictIssue = () => ({ id: "I-0007" });
  assert.equal(autoBlocker(factory), "a sync conflict is being resolved");
  factory.conflictIssue = () => null;
  factory.paused = true;
  assert.equal(autoBlocker(factory), "the factory is paused");
  await driveUpdate(factory);
  assert.ok(!factory.update, "nothing while paused");
  factory.paused = false;
  assert.equal(autoBlocker(factory), "");

  await driveUpdate(factory);
  assert.equal(factory.store.state.pull.pending, true, "the pull is queued");
  assert.equal(draining(factory), false, "the tick goes on while the pull waits");
  pulled(factory, workspace);
  // A run in flight: nothing new starts, and the restart waits for it.
  factory.store.state.active = [{ def: "build", run_id: "r1" }];
  await driveUpdate(factory);
  assert.equal(draining(factory), true);
  assert.equal(factory.restarts, 0);
  factory.store.state.active = [];
  await driveUpdate(factory);
  assert.equal(factory.restarts, 1);
  assert.equal(factory.store.state.code_restart.head, factory.repo.head());
  // The same commits never restart it by itself twice.
  factory.update = null;
  factory.autoTried = "";
  assert.equal(autoBlocker(factory), "it already restarted once for these commits");
});

test("a refused automatic pull stops the update and is not tried again for the same commits", async () => {
  const { factory, cloneDir } = setup();
  commit(cloneDir, "server/main.mjs", "v2\n");
  await driveUpdate(factory);
  factory.store.state.pull = { at: "", ok: false, error: "your checkout has uncommitted changes" };
  await driveUpdate(factory);
  assert.ok(!factory.update);
  assert.match(codeStatus(factory).failed, /uncommitted changes/);
  await driveUpdate(factory);
  assert.ok(!factory.update, "not again until the clone moves");
  assert.equal(factory.restarts, 0);
});

test("the button with a conflict open: the pull waits for the resolution without holding the tick, then restarts once", async () => {
  const dispatched = [];
  let conflict = { id: "I-0007" };
  const factory = {
    config: { workspace: "/work", supervised: true },
    baseBranch: "main",
    paused: false,
    policy: { auto_update: true },
    store: { state: { active: [], pull: null }, saveState() {} },
    repo: { ahead: () => 1, needsSync: () => Boolean(conflict), head: () => "c2" },
    restarts: 0,
    log() {},
    laneBusy: () => false,
    needsDef: () => true,
    syncProblem: () => (conflict ? "your main and the factory's commits change the same lines" : ""),
    conflictIssue: () => conflict,
    pullIntoWorkspace() { pullIntoWorkspace(factory); },
    async dispatch(def) {
      dispatched.push(def);
      factory.store.state.active.push({ def, run_id: `r${dispatched.length}`, lane: true });
    },
    async prepareRestart() {},
    onRestart() { factory.restarts += 1; },
  };
  pullAndRestart(factory);
  for (let tick = 0; tick < 3; tick += 1) {
    await drivePull(factory);
    await driveUpdate(factory);
    assert.equal(draining(factory), false, "the conflict issue can still be built and landed");
  }
  assert.equal(factory.store.state.pull.waiting, "I-0007");
  assert.equal(factory.restarts, 0);

  // The resolution landed: the pull goes on, once.
  conflict = null;
  for (let tick = 0; tick < 3; tick += 1) {
    await drivePull(factory);
    await driveUpdate(factory);
  }
  assert.deepEqual(dispatched, ["pull_into"], "one pull, not one per tick while it runs");
  assert.equal(factory.restarts, 0, "waits for the pull to finish");
  factory.store.state.active = [];
  factory.store.state.pull = { at: "", ok: true, error: "" };
  await driveUpdate(factory);
  assert.equal(factory.restarts, 1);
});

test("the button needs a launcher that restarts the factory", () => {
  const { factory } = setup({ supervised: false });
  assert.throws(() => pullAndRestart(factory), /restart it yourself/);
});

test("with automatic updates off in Settings it never pulls or restarts by itself", async () => {
  const { factory, cloneDir } = setup();
  factory.policy = { auto_update: false };
  commit(cloneDir, "server/main.mjs", "v2\n");
  assert.match(autoBlocker(factory), /automatic updates are off in Settings/);
  await driveUpdate(factory);
  assert.ok(!factory.update);
});
