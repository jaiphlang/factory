// The clone's newer factory code: detected, cleared by a restart onto it,
// and only ever shown. Nothing here pulls or restarts.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Repo } from "../workspace/repo.mjs";
import * as drift from "./drift.mjs";

const { codeDrift, codeStatus, noteRunningCode } = drift;

const git = (cwd, ...argv) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...argv], { cwd, encoding: "utf8" }).trim();

function commit(dir, path, text) {
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), text);
  git(dir, "add", "-A");
  git(dir, "commit", "--quiet", "-m", `change ${path}`);
}

// The factory runs from your checkout (home is the workspace); the clone
// is a real clone of it.
function setup() {
  const workspace = mkdtempSync(join(tmpdir(), "drift-work-"));
  git(workspace, "init", "--quiet", "--initial-branch", "main");
  commit(workspace, "server/main.mjs", "v1\n");
  const cloneDir = join(mkdtempSync(join(tmpdir(), "drift-clone-")), "clone");
  git(workspace, "clone", "--quiet", workspace, cloneDir);
  const config = { home: workspace, workspace, cloneDir };
  const repo = Object.assign(new Repo(config), { branch: "main" });
  const factory = { config, repo, baseBranch: "main", workers: { problems: () => [] } };
  noteRunningCode(factory);
  return { factory, workspace, cloneDir };
}

// What a ship does to your checkout.
function pulled(factory, workspace) {
  git(workspace, "pull", "--quiet", "--ff-only", factory.config.cloneDir, "main");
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

test("restart is asked for only once a ship brought factory code this process does not run", () => {
  const { factory, workspace, cloneDir } = setup();
  commit(cloneDir, "server/main.mjs", "v2\n");
  factory.lastShip = () => null;
  assert.equal(codeStatus(factory).restart, false, "no ship recorded");
  factory.lastShip = () => ({ commit: "abc1234", at: "2026-11-26T11:42:00Z" });
  assert.equal(codeStatus(factory).restart, false, "the new code has not shipped: your checkout lacks it");
  pulled(factory, workspace);
  assert.equal(codeStatus(factory).restart, true);
  noteRunningCode(factory);
  assert.equal(codeStatus(factory).restart, false, "a restart onto it clears it");
});

test("no drift when the factory does not run from the checkout it works on", () => {
  const { factory, cloneDir } = setup();
  factory.config.home = mkdtempSync(join(tmpdir(), "drift-home-"));
  noteRunningCode(factory);
  commit(cloneDir, "server/main.mjs", "v2\n");
  assert.deepEqual(codeDrift(factory), []);
  assert.equal(codeStatus(factory), null);
});

test("drift is a notice only: no automatic pull or restart is left", () => {
  const { factory, cloneDir } = setup();
  commit(cloneDir, "server/main.mjs", "v2\n");
  assert.deepEqual(Object.keys(codeStatus(factory)).sort(), ["behind", "behind_count", "restart", "running", "workflows"]);
  assert.deepEqual(Object.keys(drift).filter((name) => typeof drift[name] === "function").sort(), ["codeDrift", "codeStatus", "noteRunningCode"]);
});
