// The landed snapshot is the commit a sibling may read. It is not the live
// clone: an uncommitted file and a commit that has not been published stay
// out, a write fails, and git cannot lock the clone.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { after, test } from "node:test";

import { ContextRepos } from "./context.mjs";
import { LandedTree, installSnapshot, mountable, unsafe } from "./landed.mjs";

const dirs = [];

function unlock(dir) {
  chmodSync(dir, 0o755);
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const st = lstatSync(path);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) unlock(path);
    else chmodSync(path, 0o644);
  }
}

after(() => {
  for (const dir of dirs) {
    unlock(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

function git(cwd, ...args) {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8" }).trim();
}

function repo() {
  const root = mkdtempSync(join(tmpdir(), "factory-landed-"));
  dirs.push(root);
  mkdirSync(join(root, "ws"));
  const workspace = realpathSync(join(root, "ws"));
  // The default state directory lives inside the checkout. A git that walks
  // out of the snapshot finds this repository and can lock it.
  const state = join(workspace, ".jaiph", "factory", "state");
  git(workspace, "init", "--quiet", "--initial-branch", "main");
  writeFileSync(join(workspace, "README.md"), "landed\n");
  mkdirSync(join(workspace, "sub"));
  writeFileSync(join(workspace, "sub", "a.txt"), "nested\n");
  symlinkSync("README.md", join(workspace, "LINK.md"));
  symlinkSync(join(root, "outside"), join(workspace, "ESCAPE"));
  git(workspace, "add", "-A");
  git(workspace, "commit", "--quiet", "-m", "init");
  const config = { workspace, stateDir: state, cloneDir: join(state, "clone"), contextDir: join(state, "context"), handoffDir: join(state, "handoff"), isolation: "host", context: [] };
  mkdirSync(state, { recursive: true });
  git(state, "clone", "--quiet", "--branch", "main", workspace, config.cloneDir);
  config.cloneDir = realpathSync(config.cloneDir);
  return { root, workspace, config };
}

test("the snapshot is the landed commit, a write fails, and git cannot lock the clone", async () => {
  const { workspace, config } = repo();
  const tree = new LandedTree(config);
  await tree.refresh();
  const landed = tree.dir;
  assert.ok(realpathSync(landed).startsWith(realpathSync(workspace) + sep), "the snapshot lives inside the checkout");
  assert.equal(readFileSync(join(landed, "README.md"), "utf8"), "landed\n");
  assert.equal(readFileSync(join(landed, "sub", "a.txt"), "utf8"), "nested\n");
  assert.throws(() => writeFileSync(join(landed, "sub", "nope.md"), "x"), (error) => error.code === "EACCES");
  assert.equal(readFileSync(join(landed, "LINK.md"), "utf8"), "landed\n");
  assert.equal(existsSync(join(landed, "ESCAPE")), false, "a link out of the tree is dropped");
  assert.equal(readFileSync(join(landed, ".git"), "utf8"), "gitdir: /dev/null\n");
  assert.notEqual(landed, config.cloneDir);
  assert.throws(() => writeFileSync(join(landed, "nope.md"), "x"), (error) => error.code === "EACCES");
  assert.throws(() => writeFileSync(join(landed, ".git"), "gitdir: /tmp/evil\n"), (error) => error.code === "EACCES");
  assert.throws(() => execFileSync("git", ["status"], { cwd: landed, stdio: "pipe" }));
  assert.equal(existsSync(join(config.cloneDir, ".git", "index.lock")), false);
  assert.equal(existsSync(join(config.workspace, ".git", "index.lock")), false);

  writeFileSync(join(config.cloneDir, "WIP.md"), "half done\n");
  git(config.cloneDir, "add", "-A");
  git(config.cloneDir, "commit", "--quiet", "-m", "next");
  assert.equal(existsSync(join(landed, "WIP.md")), false, "a new commit is invisible until it is published");
  await tree.refresh();
  assert.equal(readFileSync(join(landed, "WIP.md"), "utf8"), "half done\n");
  writeFileSync(join(config.cloneDir, "DIRTY.md"), "not committed\n");
  await tree.refresh();
  assert.equal(existsSync(join(landed, "DIRTY.md")), false, "the live clone's uncommitted file is not in the snapshot");
});

test("a remote sibling is a note, a live clone is refused, and an undeclared sibling is not mounted", async () => {
  const { config } = repo();
  const tree = new LandedTree(config);
  await tree.refresh();
  const info = tree.info();
  const remote = mountable({ ...info, id: "far", host: "other-host", clone: config.cloneDir }, { ownClone: "/tmp/reader-clone" });
  assert.match(remote.note, /on other-host/);
  assert.equal(remote.error, undefined);
  assert.equal(remote.path, undefined);

  const live = mountable({ path: config.cloneDir, commit: info.commit, host: info.host, id: "sib", clone: config.cloneDir }, { ownClone: "/tmp/reader-clone" });
  assert.match(live.note, /live clone/);
  assert.equal(live.path, undefined);

  const ok = mountable({ ...info, id: "sib", clone: config.cloneDir }, { ownClone: "/tmp/reader-clone" });
  assert.equal(info.path, realpathSync(tree.dir));
  assert.equal(ok.path, info.path);
  assert.equal(ok.note, undefined);
  const alias = join(config.stateDir, "via-link");
  symlinkSync(info.path, alias);
  assert.equal(mountable({ path: alias, commit: info.commit, host: info.host, id: "sib", clone: config.cloneDir }, { ownClone: "/tmp/reader-clone" }).path, info.path);

  const asked = [];
  const reader = {
    ...config,
    context: [
      { name: "sib", source: "child:sib", child: "sib", branch: "" },
      { name: "far", source: "child:far", child: "far", branch: "" },
      { name: "missing", source: "child:missing", child: "missing", branch: "" },
    ],
  };
  const repos = new ContextRepos(reader);
  repos.lookup = async (id) => {
    asked.push(id);
    if (id === "sib") return ok;
    if (id === "far") return remote;
    return { error: `no sibling child "${id}"` };
  };
  await repos.syncSiblings();
  assert.deepEqual(asked, ["sib", "far", "missing"]);
  assert.deepEqual(reader.siblingMounts.map((mount) => mount.name), ["sib"]);
  assert.equal(reader.siblingMounts[0].path, info.path);
  const list = repos.list();
  const sib = list.find((entry) => entry.name === "sib");
  assert.equal(sib.seen_at, join(config.contextDir, "sib"));
  assert.notEqual(resolve(sib.seen_at), resolve(info.path));
  assert.equal(readFileSync(join(sib.seen_at, "README.md"), "utf8"), "landed\n");
  assert.throws(() => writeFileSync(join(sib.seen_at, "nope.md"), "x"), (error) => error.code === "EACCES");
  for (const name of ["clone", "ledger", "token"]) {
    assert.notEqual(resolve(sib.seen_at, "..", name), resolve(config.stateDir, name));
    assert.throws(() => writeFileSync(join(sib.seen_at, "..", name, "PWN.md"), "x"));
  }
  assert.equal(existsSync(join(config.cloneDir, "PWN.md")), false);
  assert.equal(existsSync(join(config.stateDir, "ledger", "PWN.md")), false);
  assert.equal(existsSync(join(config.stateDir, "token", "PWN.md")), false);
  const far = list.find((entry) => entry.name === "far");
  assert.equal(far.mounted, false);
  assert.equal(far.error, "");
  assert.match(far.note, /only a sibling on this machine can be mounted/);
  assert.match(list.find((entry) => entry.name === "missing").error, /no sibling child "missing"/);
  const index = readFileSync(join(config.handoffDir, "context.md"), "utf8");
  assert.match(index, /sibling child sib/);
  assert.doesNotMatch(index, /child:other/);
  assert.equal(list.some((entry) => entry.child === "other"), false);
});

test("replacing the snapshot keeps the sentinel in the directory readers have open", async () => {
  const { workspace, config } = repo();
  const tree = new LandedTree(config);
  await tree.publish();
  let mid = false;
  tree.duringPlace = () => {
    mid = true;
    assert.equal(readFileSync(join(tree.dir, ".git"), "utf8"), "gitdir: /dev/null\n");
    assert.throws(() => execFileSync("git", ["status"], { cwd: tree.dir, stdio: "pipe" }));
    assert.throws(() => writeFileSync(join(tree.dir, ".git"), "gitdir: /tmp/evil\n"), (error) => error.code === "EACCES");
    assert.equal(existsSync(join(workspace, ".git", "index.lock")), false);
    assert.equal(existsSync(join(config.cloneDir, ".git", "index.lock")), false);
  };
  writeFileSync(join(config.cloneDir, "NEW.md"), "next\n");
  git(config.cloneDir, "add", "-A");
  git(config.cloneDir, "commit", "--quiet", "-m", "next");
  await tree.publish();
  assert.equal(mid, true);
  assert.equal(readFileSync(join(tree.dir, "NEW.md"), "utf8"), "next\n");
  assert.equal(readFileSync(join(tree.dir, ".git"), "utf8"), "gitdir: /dev/null\n");
  assert.equal(unsafe(tree.dir), "");
  assert.throws(() => writeFileSync(join(tree.dir, "nope.md"), "x"), (error) => error.code === "EACCES");
  assert.equal(existsSync(join(workspace, ".git", "index.lock")), false);
});

test("a failed refresh keeps the previous sealed tree", async () => {
  const { workspace, config } = repo();
  const tree = new LandedTree(config);
  await tree.publish();
  const before = readFileSync(join(tree.dir, "README.md"), "utf8");
  writeFileSync(join(config.cloneDir, "NEW.md"), "next\n");
  git(config.cloneDir, "add", "-A");
  git(config.cloneDir, "commit", "--quiet", "-m", "next");
  tree.duringPlace = () => {
    throw new Error("disk full");
  };
  await tree.refresh();
  assert.equal(readFileSync(join(tree.dir, "README.md"), "utf8"), before);
  assert.equal(existsSync(join(tree.dir, "NEW.md")), false);
  assert.equal(readFileSync(join(tree.dir, ".git"), "utf8"), "gitdir: /dev/null\n");
  assert.equal(unsafe(tree.dir), "");
  assert.throws(() => writeFileSync(join(tree.dir, "nope.md"), "x"), (error) => error.code === "EACCES");
  assert.equal(existsSync(join(workspace, ".git", "index.lock")), false);
  assert.equal(existsSync(join(config.cloneDir, ".git", "index.lock")), false);
});

test("retiring the agent copy does not let git lock the checkout", async () => {
  const { workspace, config } = repo();
  const tree = new LandedTree(config);
  await tree.publish();
  const dest = join(config.contextDir, "sib");
  installSnapshot(tree.dir, dest, config.stateDir);
  writeFileSync(join(config.stateDir, "token"), "sibling-token\n");
  mkdirSync(join(config.stateDir, "ledger"), { recursive: true });
  writeFileSync(join(config.stateDir, "ledger", "KEEP.md"), "keep\n");
  let retired = false;
  installSnapshot(tree.dir, dest, config.stateDir, (previous) => {
    retired = true;
    assert.equal(readFileSync(join(previous, ".git"), "utf8"), "gitdir: /dev/null\n");
    assert.throws(() => execFileSync("git", ["status"], { cwd: previous, stdio: "pipe" }));
    assert.equal(existsSync(dest), false, "the published path is absent rather than unsealed");
    assert.equal(existsSync(join(workspace, ".git", "index.lock")), false);
    assert.equal(existsSync(join(config.cloneDir, ".git", "index.lock")), false);
  });
  assert.equal(retired, true);
  assert.equal(readFileSync(join(dest, "README.md"), "utf8"), "landed\n");
  assert.equal(readFileSync(join(dest, ".git"), "utf8"), "gitdir: /dev/null\n");
  assert.throws(() => writeFileSync(join(dest, "nope.md"), "x"), (error) => error.code === "EACCES");
  assert.throws(() => execFileSync("git", ["status"], { cwd: dest, stdio: "pipe" }));
  for (const name of ["clone", "ledger", "token"]) {
    assert.notEqual(resolve(dest, "..", name), resolve(config.stateDir, name));
  }
  assert.throws(() => writeFileSync(join(dest, "..", "clone", "PWN.md"), "x"));
  assert.equal(existsSync(join(config.cloneDir, "PWN.md")), false);
  assert.equal(readFileSync(join(config.stateDir, "ledger", "KEEP.md"), "utf8"), "keep\n");
  assert.equal(readFileSync(join(config.stateDir, "token"), "utf8"), "sibling-token\n");
  assert.equal(existsSync(join(workspace, ".git", "index.lock")), false);
});
