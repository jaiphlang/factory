// replaysCleanly answers what the check's `git am -3` will do, so a
// merge that needs no agent can say so before it starts.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Repo } from "./repo.mjs";

const lines = (change = {}) => `${Array.from({ length: 20 }, (_, i) => change[i + 1] ?? String(i + 1)).join("\n")}\n`;

// A clone whose head moved on since `patch` was written: `head` is what
// the newer commit did to the file the patch changes on line 8.
function replayRepo(head) {
  const dir = mkdtempSync(join(tmpdir(), "factory-replay-test-"));
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" });
  git("init", "--quiet");
  writeFileSync(join(dir, "f.txt"), lines());
  git("add", "f.txt");
  git("commit", "--quiet", "-m", "base");
  writeFileSync(join(dir, "f.txt"), lines({ 8: "eight" }));
  git("commit", "--quiet", "-am", "the patch");
  const patch = git("format-patch", "-1", "--stdout");
  git("reset", "--quiet", "--hard", "HEAD~1");
  writeFileSync(join(dir, "f.txt"), lines(head));
  git("commit", "--quiet", "-am", "landed meanwhile");
  return { repo: new Repo({ cloneDir: dir }), patch, git };
}

test("a patch whose context moved replays cleanly by three-way merge, as git am -3 does", () => {
  const { repo, patch, git } = replayRepo({ 5: "five" });
  assert.throws(() => execFileSync("git", ["apply", "--check"], { cwd: repo.config.cloneDir, input: patch, stdio: "pipe" }), "a plain apply fails");
  assert.equal(repo.replaysCleanly(patch), true);
  assert.equal(git("status", "--porcelain"), "", "the clone's files and index are untouched");
});

test("a patch that conflicts with the head does not replay cleanly", () => {
  const { repo, patch, git } = replayRepo({ 8: "EIGHT" });
  assert.equal(repo.replaysCleanly(patch), false);
  assert.equal(git("status", "--porcelain"), "");
  assert.equal(repo.replaysCleanly("not a patch"), false);
});

test("treeOf names a commit's tree, the same for commits with the same files, and empty for an unknown one", () => {
  const { repo, git } = replayRepo({ 5: "five" });
  const head = git("rev-parse", "HEAD").trim();
  git("commit", "--quiet", "--allow-empty", "-m", "same files, another commit");
  assert.equal(repo.treeOf("HEAD"), repo.treeOf(head));
  assert.equal(repo.treeOf(head), git("rev-parse", `${head}^{tree}`).trim());
  assert.equal(repo.treeOf("0".repeat(40)), "");
});

// ---- the ahead cache --------------------------------------------------------

function aheadRepos() {
  const root = mkdtempSync(join(tmpdir(), "factory-ahead-test-"));
  const run = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
  const workspace = join(root, "ws");
  const cloneDir = join(root, "clone");
  execFileSync("git", ["init", "--quiet", "-b", "main", workspace]);
  writeFileSync(join(workspace, "f.txt"), "1\n");
  run(workspace, "add", "f.txt");
  run(workspace, "commit", "--quiet", "-m", "one");
  execFileSync("git", ["clone", "--quiet", workspace, cloneDir]);
  const repo = new Repo({ workspace, cloneDir });
  repo.branch = "main";
  const commit = (dir, name) => {
    writeFileSync(join(dir, name), "x\n");
    run(dir, "add", name);
    run(dir, "commit", "--quiet", "-m", `add ${name}`);
  };
  return { repo, workspace, cloneDir, run, commit };
}

test("a repeated status read makes no git call while both branches stay put", () => {
  const { repo, cloneDir, commit } = aheadRepos();
  commit(cloneDir, "a.txt");
  assert.equal(repo.ahead(), 1);
  let calls = 0;
  const git = repo.gitText.bind(repo);
  repo.gitText = (...args) => { calls += 1; return git(...args); };
  assert.equal(repo.ahead(), 1);
  assert.equal(repo.needsSync(), false);
  assert.equal(repo.aheadLog().length, 1);
  assert.equal(repo.aheadCommits().length, 1);
  assert.equal(repo.head().length, 40);
  assert.equal(calls, 0);
});

test("the answers follow a new commit in the clone, a sync, a ship and an explicit invalidate", () => {
  const { repo, workspace, cloneDir, run, commit } = aheadRepos();
  assert.deepEqual([repo.ahead(), repo.needsSync()], [0, false]);
  commit(cloneDir, "a.txt"); // a land
  assert.equal(repo.ahead(), 1);
  commit(workspace, "w.txt"); // your branch moved on
  assert.equal(repo.needsSync(), true);
  run(cloneDir, "pull", "--quiet", "--no-rebase", "--no-edit", workspace, "main"); // a sync
  assert.deepEqual([repo.ahead(), repo.needsSync()], [2, false]);
  run(workspace, "pull", "--quiet", cloneDir, "main"); // a ship
  assert.deepEqual([repo.ahead(), repo.aheadLog()], [0, []]);
  run(workspace, "pack-refs", "--all");
  commit(cloneDir, "b.txt");
  assert.equal(repo.ahead(), 1, "packed refs are read too");
  repo.invalidate();
  assert.equal(repo.ahead(), 1);
});
