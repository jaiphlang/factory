// The read-only snapshot of this factory's newest landed commit.
//
// Docker bind-mounts this directory, so its inode stays. The .git file stays
// `gitdir: /dev/null` while the files are replaced, and a failure puts the
// previous files back. Host-mode agents are not given this path (its parent
// holds the live clone, the ledger and the token). They read a sealed copy
// (installSnapshot).

import { spawn } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const SENTINEL = "gitdir: /dev/null\n";

function real(path) {
  try { return realpathSync(path); } catch { return path; }
}

function outside(root, link) {
  const abs = resolve(dirname(link), readlinkSync(link));
  const rel = relative(real(root), real(abs));
  return rel.startsWith("..") || isAbsolute(rel);
}

// Visits every file and directory under `root`, not following links.
function walk(root, visit) {
  const queue = [root];
  while (queue.length) {
    const dir = queue.pop();
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const st = lstatSync(path);
      visit(path, st);
      if (st.isDirectory()) queue.push(path);
    }
  }
}

function dropEscapes(root) {
  const links = [];
  walk(root, (path, st) => {
    if (st.isSymbolicLink() && outside(root, path)) links.push(path);
  });
  for (const link of links) unlinkSync(link);
}

function modeOf(path) {
  return lstatSync(path).mode;
}

function writable(path) {
  chmodSync(path, modeOf(path) | 0o200);
  const queue = [path];
  while (queue.length) {
    const dir = queue.pop();
    for (const name of readdirSync(dir)) {
      const child = join(dir, name);
      const st = lstatSync(child);
      if (st.isSymbolicLink()) continue;
      chmodSync(child, st.mode | 0o200);
      if (st.isDirectory()) queue.push(child);
    }
  }
}

function readonly(path) {
  const files = [];
  walk(path, (child, st) => {
    if (!st.isSymbolicLink()) files.push(child);
  });
  for (const child of files) chmodSync(child, modeOf(child) & ~0o222);
  chmodSync(path, modeOf(path) & ~0o222);
}

function unsealDir(dir) {
  chmodSync(dir, modeOf(dir) | 0o700);
}

function sealDir(dir) {
  chmodSync(dir, modeOf(dir) & ~0o222);
}

// A directory has to be writable to be renamed. Files stay as they are, so
// the sentinel and the snapshot stay unwritable while the tree is replaced.
function unsealDirs(dir) {
  unsealDir(dir);
  for (const name of readdirSync(dir)) {
    const child = join(dir, name);
    if (lstatSync(child).isDirectory()) unsealDirs(child);
  }
}

function isSentinel(dir) {
  const git = join(dir, ".git");
  try {
    return lstatSync(git).isFile() && readFileSync(git, "utf8") === SENTINEL;
  } catch {
    return false;
  }
}

function writeSentinel(dir) {
  const git = join(dir, ".git");
  if (existsSync(git)) rmSync(git, { recursive: true, force: true });
  writeFileSync(git, SENTINEL);
  chmodSync(git, 0o444);
}

function seal(dir) {
  writable(dir);
  dropEscapes(dir);
  writeSentinel(dir);
  readonly(dir);
}

// Retired trees are deleted only under this directory. Its .git file is the
// sentinel, so once a reader still has the old tree open, removing that
// tree's sentinel cannot make git walk into the checkout.
let slots = 0;

function ensureGrave(stateDir) {
  const grave = join(stateDir, ".snap-grave");
  mkdirSync(grave, { recursive: true });
  if (!isSentinel(grave)) writeSentinel(grave);
  return grave;
}

function slot(grave, label) {
  return join(grave, `${label}-${process.pid}-${slots++}`);
}

function discard(dir) {
  if (!existsSync(dir)) return;
  writable(dir);
  rmSync(dir, { recursive: true, force: true });
}

function ensureDest(dest) {
  if (existsSync(dest)) return;
  mkdirSync(dest, { recursive: true });
  writeSentinel(dest);
  sealDir(dest);
}

function moveAside(dest, backup) {
  for (const name of readdirSync(dest)) {
    if (name === ".git" && isSentinel(dest)) continue;
    renameSync(join(dest, name), join(backup, name));
  }
  if (!isSentinel(dest)) writeSentinel(dest);
}

function restore(dest, backup, added) {
  unsealDir(dest);
  for (const name of added) rmSync(join(dest, name), { recursive: true, force: true });
  for (const name of readdirSync(backup)) {
    if (name === ".git" || existsSync(join(dest, name))) continue;
    renameSync(join(backup, name), join(dest, name));
  }
  if (!isSentinel(dest)) writeSentinel(dest);
}

// Keeps dest's inode (Docker is mounted on it) and its .git sentinel.
async function placeInto(dest, staging, grave, duringPlace) {
  ensureDest(dest);
  const backup = slot(grave, "bak");
  mkdirSync(backup);
  const added = [];
  let done = false;
  unsealDirs(dest);
  try {
    moveAside(dest, backup);
    if (duringPlace) await duringPlace();
    unsealDirs(staging);
    for (const name of readdirSync(staging)) {
      if (name === ".git") continue;
      renameSync(join(staging, name), join(dest, name));
      added.push(name);
    }
    done = true;
  } catch (error) {
    restore(dest, backup, added);
    done = true;
    throw error;
  } finally {
    readonly(dest);
    if (done) discard(backup);
  }
}

// The directory itself must be writable to be renamed, then sealed again.
function moveSealed(from, to) {
  unsealDir(from);
  renameSync(from, to);
  sealDir(to);
}

function swapSealed(dest, staging, grave, observe) {
  mkdirSync(dirname(dest), { recursive: true });
  if (!existsSync(dest)) {
    moveSealed(staging, dest);
    return;
  }
  const retired = slot(grave, "old");
  moveSealed(dest, retired);
  try {
    observe?.(retired);
    moveSealed(staging, dest);
  } catch (error) {
    if (!existsSync(dest) && existsSync(retired)) moveSealed(retired, dest);
    throw error;
  }
  discard(retired);
}

// A sealed copy of `src` at `dest`. The published path is never a writable
// tree: the new tree is sealed first, then renamed into place. `observe`
// sees the previous tree after it has left that path and before it is deleted.
export function installSnapshot(src, dest, stateDir, observe) {
  const grave = ensureGrave(stateDir);
  const staging = slot(grave, "copy");
  mkdirSync(staging, { recursive: true });
  try {
    cpSync(src, staging, { recursive: true, verbatimSymlinks: true });
    seal(staging);
    swapSealed(dest, staging, grave, observe);
  } catch (error) {
    discard(staging);
    throw error;
  }
}

export function removeTree(dir, stateDir) {
  if (!existsSync(dir)) return;
  try {
    const retired = slot(ensureGrave(stateDir), "rm");
    renameSync(dir, retired);
    discard(retired);
  } catch {
    if (!existsSync(dir)) return;
    writable(dir);
    rmSync(dir, { recursive: true, force: true });
  }
}

export function releaseTree(dir) {
  if (existsSync(dir)) writable(dir);
}

// Why `root` cannot be mounted, or "" when it is a sealed snapshot.
export function unsafe(root) {
  let st;
  try {
    st = lstatSync(root);
  } catch {
    return "missing";
  }
  if (!st.isDirectory()) return "not a directory";
  if (st.mode & 0o222) return "writable";
  let sentinel = false;
  let reason = "";
  walk(root, (path, stat) => {
    if (reason) return;
    if (stat.isSymbolicLink()) {
      if (outside(root, path)) reason = "link";
      return;
    }
    if (stat.mode & 0o222) reason = "writable";
    else if (stat.isDirectory() && path.endsWith(`${sep}.git`)) reason = "git";
    else if (path.endsWith(`${sep}.git`) && readFileSync(path, "utf8") !== SENTINEL) reason = "git";
    else if (path.endsWith(`${sep}.git`)) sentinel = true;
  });
  if (reason) return reason;
  return sentinel ? "" : "open";
}

function contained(path, parent) {
  if (!parent || !existsSync(parent) || !existsSync(path)) return false;
  const dir = real(path);
  const base = real(parent);
  return dir === base || dir.startsWith(base + sep);
}

// The mount decision for one reported snapshot. `note` leaves it unmounted
// and does not fail a build; `error` is a plain note for an unknown or
// unreachable sibling. A usable snapshot returns its real path.
export function mountable(reported, { ownClone, host = hostname() } = {}) {
  const id = String(reported?.id ?? "");
  const who = `sibling "${id}"`;
  if (reported?.host && reported.host !== host) {
    return { note: `${who} is on ${reported.host}; only a sibling on this machine can be mounted` };
  }
  const path = String(reported?.path ?? "");
  if (!path.startsWith("/") || !existsSync(path)) return { error: `${who} is unreachable` };
  if (/[:\n,]/.test(path)) return { note: `${who} landed snapshot cannot be mounted` };
  let resolved;
  try {
    resolved = realpathSync(path);
  } catch {
    return { error: `${who} is unreachable` };
  }
  if (contained(resolved, reported?.clone) || contained(resolved, ownClone)) return { note: `${who} offered its live clone; mounting the landed snapshot only` };
  const problem = unsafe(resolved);
  if (problem === "missing") return { error: `${who} is unreachable` };
  if (problem === "git") return { note: `${who} offered its live clone; mounting the landed snapshot only` };
  if (problem) return { note: `${who} landed snapshot is not a read-only tree` };
  return { path: resolved, commit: String(reported?.commit ?? "") };
}

function archiveInto(clone, commit, dest) {
  return new Promise((resolveArchive, reject) => {
    const git = spawn("git", ["-C", clone, "archive", "--format=tar", commit], { stdio: ["ignore", "pipe", "pipe"] });
    const tar = spawn("tar", ["-x", "-C", dest], { stdio: ["pipe", "ignore", "pipe"] });
    const err = [];
    git.stderr.on("data", (chunk) => err.push(chunk));
    tar.stderr.on("data", (chunk) => err.push(chunk));
    git.stdout.pipe(tar.stdin);
    let failed = null;
    let left = 2;
    const finish = (code, which) => {
      if (code !== 0 && !failed) failed = new Error(Buffer.concat(err).toString().trim() || `${which} exited ${code}`);
      if (--left === 0) failed ? reject(failed) : resolveArchive();
    };
    git.on("error", reject);
    tar.on("error", reject);
    git.on("close", (code) => finish(code, "git archive"));
    tar.on("close", (code) => finish(code, "tar"));
  });
}

export class LandedTree {
  constructor(config, log = () => {}) {
    this.config = config;
    this.log = log;
    this.dir = join(real(config.stateDir), "landed");
    this.commit = "";
    this.host = hostname();
    this.pending = null;
    // Tests stand here while the previous files are set aside. The sentinel
    // is still in the published directory. A throw puts the files back.
    this.duringPlace = null;
  }

  info() {
    return { path: real(this.dir), commit: this.commit, host: this.host };
  }

  // A clean stop makes the tree writable again, so the state directory can
  // be removed. While the factory runs, a write fails.
  release() {
    if (existsSync(this.dir)) writable(this.dir);
  }

  // One publish at a time. A failure keeps the previous tree and is logged.
  refresh() {
    this.pending = (this.pending ?? Promise.resolve()).then(() => this.publish()).catch((error) => {
      this.log(`landed snapshot: ${error.message}`);
    });
    return this.pending;
  }

  async publish() {
    let commit = "";
    try {
      commit = await revParse(this.config.cloneDir);
    } catch {
      return;
    }
    if (commit === this.commit && unsafe(this.dir) === "") return;
    const grave = ensureGrave(this.config.stateDir);
    const staging = slot(grave, "next");
    mkdirSync(staging, { recursive: true });
    try {
      await archiveInto(this.config.cloneDir, commit, staging);
      seal(staging);
      await placeInto(this.dir, staging, grave, this.duringPlace);
      this.commit = commit;
      this.dir = real(this.dir);
    } finally {
      discard(staging);
    }
  }
}

function revParse(clone) {
  return new Promise((resolveRev, reject) => {
    const git = spawn("git", ["-C", clone, "rev-parse", "HEAD"], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    git.stdout.on("data", (chunk) => {
      out += chunk;
    });
    git.on("error", reject);
    git.on("close", (code) => (code === 0 ? resolveRev(out.trim()) : reject(new Error("no landed commit"))));
  });
}
