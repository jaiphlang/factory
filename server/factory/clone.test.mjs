// The agent worker is replaced only when the workflows really changed: that
// starts a second container until the runs in flight end, so a settings
// save or a pull that leaves the workflows alone must not ask for it.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Repo } from "../workspace/repo.mjs";
import { drivePull, pullIntoWorkspace, settleSave, settleSync } from "./clone.mjs";

function fakeFactory(cloneDir = "") {
  const config = { cloneDir, flowsRel: "flows", handoffDir: mkdtempSync(join(tmpdir(), "factory-handoff-")) };
  return {
    config,
    flowsChanged: false,
    baseBranch: "main",
    repo: Object.assign(new Repo(config), { upstreamHead: () => "" }),
    store: { state: { saves: {}, active: [] }, saveState() {} },
    log() {},
    parseResult: (run) => JSON.parse(run.result_text),
    settingsSaved() {},
    needsDef: () => true,
  };
}

test("a save restarts the worker only when it writes the workflows", () => {
  const settings = fakeFactory();
  settleSave(settings, { run_id: "a", files: [".jaiph/factory/factory.json"] }, { result_text: '{"commit":"c1"}' }, "succeeded", "");
  assert.equal(settings.flowsChanged, false);

  const flows = fakeFactory();
  settleSave(flows, { run_id: "b", files: ["flows/build.jh"] }, { result_text: '{"commit":"c2"}' }, "succeeded", "");
  assert.equal(flows.flowsChanged, true);
});

test("a sync restarts the worker only when the commits it took change the workflows", () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-clone-"));
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: dir, encoding: "utf8" }).trim();
  try {
    git("init", "--quiet", "--initial-branch", "main");
    mkdirSync(join(dir, "flows"));
    writeFileSync(join(dir, "flows", "factory.jh"), "# v1\n");
    git("add", "-A");
    git("commit", "--quiet", "-m", "one");
    const first = git("rev-parse", "HEAD");
    writeFileSync(join(dir, "README.md"), "docs\n");
    git("add", "-A");
    git("commit", "--quiet", "-m", "docs");
    const docs = git("rev-parse", "HEAD");
    writeFileSync(join(dir, "flows", "factory.jh"), "# v2\n");
    git("commit", "--quiet", "-am", "flows");
    const flows = git("rev-parse", "HEAD");

    const sync = (factory, from, to) => settleSync(factory, { result_text: `fast-forwarded|${to}|${to}|${from}` }, "succeeded", "");
    const quiet = fakeFactory(dir);
    sync(quiet, first, docs);
    assert.equal(quiet.flowsChanged, false);

    const moved = fakeFactory(dir);
    sync(moved, docs, flows);
    assert.equal(moved.flowsChanged, true);

    // Older workflows print no previous head: assume the workflows changed.
    const unknown = fakeFactory(dir);
    settleSync(unknown, { result_text: `merged|${docs}|${docs}` }, "succeeded", "");
    assert.equal(unknown.flowsChanged, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a pull waits for the agent resolving a conflict instead of refusing", async () => {
  const dispatched = [];
  let conflict = { id: "I-0007" };
  let needsSync = true;
  const factory = {
    ...fakeFactory(),
    laneBusy: () => false,
    syncProblem: () => (conflict ? "your main and the factory's commits change the same lines" : ""),
    conflictIssue: () => conflict,
    dispatch: async (def) => dispatched.push(def),
  };
  factory.repo = { needsSync: () => needsSync };
  pullIntoWorkspace(factory);

  await drivePull(factory);
  assert.equal(factory.store.state.pull.pending, true);
  assert.equal(factory.store.state.pull.ok, true);
  assert.equal(factory.store.state.pull.waiting, "I-0007");
  assert.deepEqual(dispatched, []);

  // The resolution landed: the clone has your commits, so the pull goes on.
  conflict = null;
  needsSync = false;
  await drivePull(factory);
  assert.deepEqual(dispatched, ["pull_into"]);
});

test("a pull still refuses a sync problem nobody is resolving", async () => {
  const factory = {
    ...fakeFactory(),
    laneBusy: () => false,
    syncProblem: () => "the clone has uncommitted changes",
    conflictIssue: () => null,
    dispatch: async () => assert.fail("nothing should run"),
  };
  factory.repo = { needsSync: () => true };
  pullIntoWorkspace(factory);
  await drivePull(factory);
  assert.equal(factory.store.state.pull.ok, false);
  assert.match(factory.store.state.pull.error, /uncommitted changes/);
});
