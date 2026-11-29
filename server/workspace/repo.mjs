// The factory's own clone of the repository.
//
// The factory never commits to the checkout you work in; a pull only
// fast-forwards it. It keeps a clone under the state directory, lands
// reviewed patches there as commits, and you pull from it. This module creates the clone (installation, not work)
// and answers read-only questions about it. Every later write to the clone
// goes through the host defs in flows/host/ and flows/steps/land.jh, except commitFactoryFile,
// which commits one factory.json key migration before the workers start.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";

import { applyFlowsSetting } from "./config.mjs";

// What `jaiph-factory init` copies into a repository.
export const SHIPPED = ["flows", "skills"];

export function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

export function walk(dir, base = dir, out = []) {
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, base, out);
    else out.push(relative(base, path).split(sep).join("/"));
  }
  return out;
}

export function shippedHashes(home) {
  const files = {};
  for (const part of SHIPPED) {
    const root = join(home, part);
    for (const path of walk(root)) files[`${part}/${path}`] = sha256(readFileSync(join(root, path)));
  }
  return files;
}

export class Repo {
  constructor(config, log = () => {}) {
    this.config = config;
    this.log = log;
    this.branch = "";
  }

  git(cwd, ...args) {
    return this.gitText(cwd, ...args).trim();
  }

  // The same output untrimmed: a patch must keep the blank line that ends
  // its last binary block, or git am calls it corrupt.
  gitText(cwd, ...args) {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 32 * 1024 * 1024 });
  }

  tryGit(cwd, ...args) {
    try {
      return this.git(cwd, ...args);
    } catch {
      return null;
    }
  }

  // ---- installation -------------------------------------------------------

  bootstrap() {
    const { config } = this;
    for (const dir of [config.stateDir, config.scratchDir, config.handoffDir, config.runsDir]) {
      mkdirSync(dir, { recursive: true });
    }
    // The state directory ignores itself, so it never shows up in your
    // `git status` even before you pull the factory's first commit.
    writeFileSync(join(config.stateDir, ".gitignore"), "*\n");

    this.branch = config.base_branch || this.tryGit(config.workspace, "symbolic-ref", "--quiet", "--short", "HEAD") || "";
    if (!this.branch) {
      throw new Error("your checkout is on a detached commit; set base_branch in the factory config or check out a branch");
    }
    if (this.tryGit(config.workspace, "rev-parse", "--verify", "--quiet", `refs/heads/${this.branch}`) === null) {
      throw new Error(`branch "${this.branch}" does not exist in ${config.workspace}`);
    }

    // The factory runs the workflows that are committed on your branch, in
    // the directory its committed factory.json names ("flows").
    let settings = {};
    try {
      settings = JSON.parse(this.tryGit(config.workspace, "show", `refs/heads/${this.branch}:.jaiph/factory/factory.json`) ?? "{}");
    } catch {
      // An unreadable file is reported when the behaviour is loaded.
    }
    applyFlowsSetting(config, settings.flows);
    const entry = `${config.flowsRel}/factory.jh`;
    if (this.tryGit(config.workspace, "cat-file", "-e", `refs/heads/${this.branch}:${entry}`) === null) {
      throw new Error(existsSync(join(config.workspace, entry))
        ? `the factory's workflows are in ${config.workspace}/${config.flowsRel} but not committed on ${this.branch}; review and commit them, then start again`
        : `this repository has no factory workflows yet; run "jaiph-factory init" in ${config.workspace}, commit .jaiph/factory, then start again`);
    }

    if (!existsSync(join(config.cloneDir, ".git"))) {
      this.git(config.stateDir, "clone", "--quiet", "--branch", this.branch, config.workspace, config.cloneDir);
      this.log(`created the factory's clone at ${config.cloneDir} (branch ${this.branch})`);
    } else if (this.git(config.cloneDir, "symbolic-ref", "--short", "HEAD") !== this.branch) {
      throw new Error(`the factory's clone is on another branch than "${this.branch}"; remove ${config.cloneDir} to start over`);
    } else {
      this.abortInterrupted();
    }
  }

  // A landing, sync or undo cut off by a restart can leave git mid-operation
  // in the clone, and every later write would refuse. Nothing else writes
  // there and no run is alive yet, so the half-done operation is undone.
  abortInterrupted() {
    const gitDir = join(this.config.cloneDir, ".git");
    const pending = [["rebase-apply", "am"], ["MERGE_HEAD", "merge"], ["REVERT_HEAD", "revert"], ["CHERRY_PICK_HEAD", "cherry-pick"]];
    for (const [marker, command] of pending) {
      if (!existsSync(join(gitDir, marker))) continue;
      const done = this.tryGit(this.config.cloneDir, command, "--abort") !== null;
      this.log(done ? `undid an interrupted git ${command} in the factory's clone` : `could not undo an interrupted git ${command} in the factory's clone`);
    }
  }

  shippedFiles() {
    return shippedHashes(this.config.home);
  }

  // ---- read-only questions ------------------------------------------------

  head() {
    return this.git(this.config.cloneDir, "rev-parse", "HEAD");
  }

  // The tree of `commit` in the clone, or "" when it is not there.
  treeOf(commit) {
    return this.tryGit(this.config.cloneDir, "rev-parse", "--verify", "--quiet", `${commit}^{tree}`) ?? "";
  }

  upstreamHead() {
    return this.tryGit(this.config.workspace, "rev-parse", "--verify", "--quiet", `refs/heads/${this.branch}`) ?? "";
  }

  // "owner/repo" when your checkout's origin is on GitHub, else "".
  githubProject() {
    const origin = this.tryGit(this.config.workspace, "remote", "get-url", "origin") ?? "";
    const match = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(origin);
    return match ? `${match[1]}/${match[2]}` : "";
  }

  // True when your branch has a commit the clone does not contain.
  needsSync() {
    const upstream = this.upstreamHead();
    if (!upstream) return false;
    return this.tryGit(this.config.cloneDir, "merge-base", "--is-ancestor", upstream, "HEAD") === null;
  }

  // Commits in the clone that your branch does not have yet.
  ahead() {
    const upstream = this.upstreamHead();
    if (!upstream) return 0;
    const count = this.tryGit(this.config.cloneDir, "rev-list", "--count", `${upstream}..HEAD`);
    return count === null ? 0 : Number(count);
  }

  // The SHAs behind ahead(), newest first.
  aheadCommits() {
    const upstream = this.upstreamHead();
    if (!upstream) return [];
    return (this.tryGit(this.config.cloneDir, "rev-list", `${upstream}..HEAD`) ?? "").split("\n").filter(Boolean);
  }

  // The same commits with their subjects, newest first.
  aheadLog() {
    const upstream = this.upstreamHead();
    if (!upstream) return [];
    const out = this.tryGit(this.config.cloneDir, "log", "--format=%H%x09%s", `${upstream}..HEAD`) ?? "";
    return out.split("\n").filter(Boolean).map((line) => {
      const [sha, ...subject] = line.split("\t");
      return { sha, subject: subject.join("\t") };
    });
  }

  // The commits `to` has and `from` does not, newest first; all of `to`'s
  // history when `from` is "". Empty when git does not know either, or
  // either is not a commit hash.
  commitsBetween(from, to) {
    const hash = /^[0-9a-f]{7,64}$/;
    if (!hash.test(to) || (from && !hash.test(from))) return [];
    const out = this.tryGit(this.config.cloneDir, "rev-list", from ? `${from}..${to}` : to) ?? "";
    return out.split("\n").filter(Boolean);
  }

  recentCommits(limit = 8) {
    const out = this.tryGit(this.config.cloneDir, "log", `-${limit}`, "--format=%H%x09%an%x09%cI%x09%s") ?? "";
    return out.split("\n").filter(Boolean).map((line) => {
      const [sha, author, at, subject] = line.split("\t");
      return { sha, author, at, subject };
    });
  }

  // Shipped workflow files whose shipped version changed since they were
  // copied into this repository.
  // Where a shipped file ("flows/x.jh", "skills/…") lives in this
  // repository: shipped flows go to the workflows directory.
  localShippedPath(key) {
    return key.startsWith("flows/") ? `${this.config.flowsRel}/${key.slice(6)}` : `.jaiph/factory/${key}`;
  }

  // The shipped name of a repository path, or null.
  shippedKeyFor(path) {
    if (path.startsWith(`${this.config.flowsRel}/`)) return `flows/${path.slice(this.config.flowsRel.length + 1)}`;
    return path.startsWith(".jaiph/factory/skills/") ? path.slice(".jaiph/factory/".length) : null;
  }

  shippedDrift() {
    const recordFile = join(this.config.cloneDir, ".jaiph", "factory", "shipped.json");
    if (!existsSync(recordFile)) return [];
    let recorded;
    try {
      recorded = JSON.parse(readFileSync(recordFile, "utf8")).files ?? {};
    } catch {
      return [];
    }
    const drift = [];
    for (const [path, hash] of Object.entries(this.shippedFiles())) {
      if (recorded[path] === hash) continue;
      const local = join(this.config.cloneDir, this.localShippedPath(path));
      const localHash = existsSync(local) ? sha256(readFileSync(local)) : "";
      if (localHash === hash) continue;
      drift.push({
        path: this.localShippedPath(path),
        shipped: path,
        status: recorded[path] === undefined ? "new" : "changed",
        edited_here: Boolean(localHash) && localHash !== recorded[path],
      });
    }
    return drift;
  }

  // ---- whole files, for reading a patch in context -------------------------

  // A file's bytes at `commit` in the clone, or null when it is not there.
  fileAt(commit, path) {
    try {
      return execFileSync("git", ["show", `${commit}:${path}`], { cwd: this.config.cloneDir, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 32 * 1024 * 1024 });
    } catch {
      return null;
    }
  }

  // A file's bytes after `patch` is applied on `commit`, or null when the
  // patch deletes it. Works in a throwaway index, so the clone's files and
  // index are never touched.
  fileAfter(commit, patch, path) {
    const dir = mkdtempSync(join(tmpdir(), "factory-index-"));
    const options = { cwd: this.config.cloneDir, env: { ...process.env, GIT_INDEX_FILE: join(dir, "index") }, stdio: ["pipe", "pipe", "pipe"], maxBuffer: 32 * 1024 * 1024 };
    try {
      execFileSync("git", ["read-tree", commit], options);
      execFileSync("git", ["apply", "--cached", "--whitespace=nowarn"], { ...options, input: patch });
      const entry = execFileSync("git", ["ls-files", "-s", "--", path], { ...options, encoding: "utf8" }).trim();
      if (!entry) return null;
      return execFileSync("git", ["cat-file", "blob", entry.split(/\s+/)[1]], options);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // Whether `patch` replays on the clone's head without a conflict, as the
  // check's `git am -3` does: a plain apply, else a three-way merge from
  // the blobs the patch names. Works in a throwaway index, so the clone's
  // files and index are never touched.
  replaysCleanly(patch) {
    const dir = mkdtempSync(join(tmpdir(), "factory-replay-"));
    const options = { cwd: this.config.cloneDir, env: { ...process.env, GIT_INDEX_FILE: join(dir, "index") }, stdio: ["pipe", "pipe", "pipe"], maxBuffer: 128 * 1024 * 1024 };
    try {
      execFileSync("git", ["read-tree", "HEAD"], options);
      execFileSync("git", ["apply", "--cached", "--3way", "--whitespace=nowarn"], { ...options, input: patch });
      return true;
    } catch {
      return false;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---- submitted patches -----------------------------------------------------

  // Whether `commit` is in the history of the clone's head.
  inHistory(commit) {
    if (!/^[0-9a-f]{7,64}$/.test(String(commit))) return false;
    return this.tryGit(this.config.cloneDir, "merge-base", "--is-ancestor", commit, "HEAD") !== null;
  }

  // What git am would take from one mail: author, email, date, subject and
  // the commit message. A plain diff has none of them.
  mailInfo(mail) {
    const dir = mkdtempSync(join(tmpdir(), "factory-mail-"));
    try {
      const out = execFileSync("git", ["mailinfo", join(dir, "msg"), join(dir, "patch")], { cwd: this.config.cloneDir, input: mail, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
      const field = (name) => new RegExp(`^${name}: (.*)$`, "m").exec(out)?.[1].trim() ?? "";
      return { author: field("Author"), email: field("Email"), date: field("Date"), subject: field("Subject"), message: readFileSync(join(dir, "msg"), "utf8").trim() };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // Applies `diffs` in order on `base` in a throwaway index and writes the
  // result as one mail, the way the build flows write a patch. Returns the
  // mail and each file's [path, insertions, deletions], or throws naming the
  // first diff that does not apply. Only objects are written to the clone:
  // its files, index and branches are never touched.
  squashDiffs(base, diffs, { author, email, date, message }) {
    const dir = mkdtempSync(join(tmpdir(), "factory-squash-"));
    const factory = { GIT_COMMITTER_NAME: "Jaiph Factory", GIT_COMMITTER_EMAIL: "no-reply@jaiph.org" };
    const who = author && email ? { GIT_AUTHOR_NAME: author, GIT_AUTHOR_EMAIL: email } : { GIT_AUTHOR_NAME: factory.GIT_COMMITTER_NAME, GIT_AUTHOR_EMAIL: factory.GIT_COMMITTER_EMAIL };
    const env = { ...process.env, GIT_INDEX_FILE: join(dir, "index"), ...factory, ...who, ...(date ? { GIT_AUTHOR_DATE: date } : {}) };
    const run = (args, input) => execFileSync("git", args, { cwd: this.config.cloneDir, env, input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], maxBuffer: 128 * 1024 * 1024 }).trim();
    try {
      run(["read-tree", base]);
      diffs.forEach((diff, index) => {
        try {
          run(["apply", "--cached", "--whitespace=nowarn"], diff);
        } catch (error) {
          const why = String(error.stderr || error.message).trim().split("\n")[0];
          throw new Error(diffs.length > 1 ? `mail ${index + 1} of ${diffs.length} does not apply after the ones before it on ${base.slice(0, 12)}: ${why}` : `the patch does not apply on ${base.slice(0, 12)}: ${why}`);
        }
      });
      const commit = run(["-c", "commit.gpgsign=false", "commit-tree", run(["write-tree"]), "-p", base], `${message}\n`);
      const stat = run(["diff-tree", "--numstat", "-r", base, commit]).split("\n").filter(Boolean).map((line) => {
        const [insertions, deletions, ...path] = line.split("\t");
        return [path.join("\t"), Number(insertions) || 0, Number(deletions) || 0];
      });
      const text = execFileSync("git", ["-c", "format.signature=", "-c", "format.signatureFile=", "-c", "diff.noprefix=false", "-c", "diff.mnemonicPrefix=false", "format-patch", "--no-signature", "--no-notes", "--no-cover-letter", "--no-attach", "--no-add-header", "--no-base", "--src-prefix=a/", "--dst-prefix=b/", "--stdout", "-1", commit], { cwd: this.config.cloneDir, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 128 * 1024 * 1024 });
      return { text, stat };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

const GIT_PENDING = ["MERGE_HEAD", "REVERT_HEAD", "CHERRY_PICK_HEAD", "rebase-merge", "rebase-apply"];

function gitFailure(error) {
  return String(error?.stderr || error?.message || "git failed").split("\n").find((line) => line.trim()) || "git failed";
}

// Commits one file in the clone, the way a Settings save commits factory.json:
// that path only, as Jaiph Factory, hooks skipped so a repository hook cannot
// stop the migration. Other staged or uncommitted paths stay as they are.
// Throws before writing when the clone cannot take a commit safely.
export function commitFactoryFile(cloneDir, relativePath, content, message) {
  const root = resolve(cloneDir);
  const file = resolve(root, relativePath);
  const rel = relative(root, file);
  if (!rel || rel.startsWith("..") || rel.split(sep).includes("..")) throw new Error("factory.json is outside the clone, so it was not rewritten");
  if (!existsSync(join(root, ".git"))) throw new Error("the clone is not a git repository, so factory.json was not rewritten");
  if (GIT_PENDING.some((marker) => existsSync(join(root, ".git", marker)))) {
    throw new Error("the clone has an unfinished git operation, so factory.json was not rewritten");
  }
  let status = "";
  try {
    status = execFileSync("git", ["status", "--porcelain", "--", rel], { cwd: root, encoding: "utf8" }).trim();
  } catch (error) {
    throw new Error(`the clone is not a git repository, so factory.json was not rewritten: ${gitFailure(error)}`);
  }
  if (status.split("\n").some((line) => /^(UU|AA|DD|AU|UA|DU|UD)/.test(line))) {
    throw new Error("factory.json has a merge conflict, so it was not rewritten");
  }
  const before = existsSync(file) ? readFileSync(file, "utf8") : null;
  const wrote = before !== content;
  if (wrote) writeFileSync(file, content);
  try {
    status = execFileSync("git", ["status", "--porcelain", "--", rel], { cwd: root, encoding: "utf8" }).trim();
  } catch (error) {
    throw new Error(`factory.json could not be committed: ${gitFailure(error)}`);
  }
  if (!status) return { committed: false, wrote };
  try {
    execFileSync("git", [
      "-c", "user.name=Jaiph Factory", "-c", "user.email=no-reply@jaiph.org", "-c", "commit.gpgsign=false",
      "commit", "--quiet", "--no-verify", "--only", "-m", message, "--", rel,
    ], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Jaiph Factory",
        GIT_AUTHOR_EMAIL: "no-reply@jaiph.org",
        GIT_COMMITTER_NAME: "Jaiph Factory",
        GIT_COMMITTER_EMAIL: "no-reply@jaiph.org",
      },
    });
  } catch (error) {
    throw new Error(`factory.json could not be committed: ${gitFailure(error)}`);
  }
  return { committed: true, wrote };
}
