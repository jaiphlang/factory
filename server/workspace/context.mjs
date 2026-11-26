// Related repositories: other codebases agents may read while they work on
// this one, but never change. Listed in factory.json:
//
//   "context": [
//     { "name": "chaincode", "path": "~/work/chaincode" },
//     { "name": "sdk", "url": "git@gitlab.com:acme/sdk.git", "branch": "main" },
//     { "name": "web", "child": "web" }
//   ]
//
// The factory keeps its own checkout of a path or url under
// state/context/<name>, at the newest commit of the branch, and refreshes
// it on a timer. A `child` names a sibling child factory. That mount is a
// sealed copy of the sibling's landed snapshot (server/workspace/landed.mjs),
// declared here and never inferred, and only when the sibling is on this
// machine. The copy is what host-mode agents read. Docker bind-mounts the
// sibling's own snapshot, not this copy, and not the live clone. Agents see
// every entry read-only (/context/<name> in Docker isolation). The list,
// with where each one is and which commit it is at, is written to
// state/handoff/context.md, which the workflows put in their prompts.

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { LandedTree, installSnapshot, mountable, releaseTree, removeTree, unsafe } from "./landed.mjs";

export { LandedTree, mountable };

const git = promisify(execFile);
const NAME = /^[a-z0-9][a-z0-9_-]{0,40}$/;
// Plain transports only: no ext:: or fd:: helpers that run commands.
const GIT_ENV = { GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "file:git:http:https:ssh" };

// Checks one factory.json entry and resolves its source. The entry's own
// path or url is kept as written, for the Resources page to edit.
export function validateContext(entry, workspace) {
  if (!NAME.test(entry?.name ?? "")) throw new Error(`context name must be lowercase letters, digits, "-" or "_": "${entry?.name}"`);
  const { name } = entry;
  const child = String(entry.child ?? "");
  const kinds = [Boolean(entry.path), Boolean(entry.url), Boolean(child)].filter(Boolean).length;
  if (kinds !== 1) throw new Error(`context "${name}" needs exactly one of "path", "url" or "child"`);
  if (child) {
    if (!NAME.test(child)) throw new Error(`context "${name}" child is not a child id: "${child}"`);
    if (entry.branch) throw new Error(`context "${name}" names a sibling child, so it has no branch`);
    return { name, source: `child:${child}`, child, branch: "" };
  }
  const branch = String(entry.branch ?? "");
  if (branch && !/^[\w./-]+$/.test(branch)) throw new Error(`context "${name}" branch is not a branch name: "${branch}"`);
  if (entry.url) {
    const url = String(entry.url);
    if (url.startsWith("-") || /^\w+::/.test(url)) throw new Error(`context "${name}" url is not a plain git URL`);
    return { name, source: url, branch, url };
  }
  const path = resolve(workspace, String(entry.path).replace(/^~(?=$|\/)/, homedir()));
  if (path === workspace) throw new Error(`context "${name}" is the repository the factory works on`);
  return { name, source: path, branch, path: String(entry.path) };
}

export class ContextRepos {
  constructor(config, log = () => {}) {
    this.config = config;
    this.log = log;
    this.dir = config.contextDir;
    this.state = new Map();
    this.running = null;
    this.again = false;
    // Set by main: asks the parent for a sibling's landed snapshot.
    this.lookup = null;
    this.onMounts = null;
    this.mountKey = "";
    this.config.siblingMounts = [];
    this.reconcile();
  }

  // Follows the list in config.context, which a save from the Resources
  // page changes while the factory runs: new names get a fresh status, and
  // removed ones are forgotten.
  reconcile() {
    const names = new Set(this.config.context.map((entry) => entry.name));
    for (const name of this.state.keys()) if (!names.has(name)) this.state.delete(name);
    for (const name of names) {
      if (!this.state.has(name)) this.state.set(name, { commit: "", subject: "", date: "", branch: "", synced_at: null, error: "", note: "", mount: "", syncing: false });
    }
  }

  // Where an agent sees a repository. A sibling that is not mounted has
  // no path: the prompt says so instead of pointing at an empty directory.
  // Host mode is this factory's copy, never the sibling's state directory.
  seenAt(name) {
    const entry = this.config.context.find((item) => item.name === name);
    if (entry?.child && !this.state.get(name)?.mount) return "";
    return this.config.isolation === "docker" ? `/context/${name}` : join(this.dir, name);
  }

  // A clean stop makes sibling copies writable so the state directory can
  // be removed. While the factory runs, a write in one fails.
  release() {
    for (const entry of this.config.context) {
      if (entry.child) releaseTree(join(this.dir, entry.name));
    }
  }

  // Creates the directories before the workers start (Docker mounts them),
  // and removes checkouts of repositories no longer listed.
  prepare() {
    this.reconcile();
    mkdirSync(this.dir, { recursive: true });
    for (const name of readdirSync(this.dir)) {
      if (!this.state.has(name)) removeTree(join(this.dir, name), this.config.stateDir);
    }
    for (const name of this.state.keys()) mkdirSync(join(this.dir, name), { recursive: true });
    this.writeIndex();
  }

  async run(cwd, ...args) {
    const { stdout } = await git("git", args, { cwd, env: { ...process.env, ...GIT_ENV }, timeout: 10 * 60 * 1000, maxBuffer: 4 * 1024 * 1024 });
    return stdout.trim();
  }

  // Sibling mounts, before the agent container starts and again on the
  // same timer as the other repositories. An unknown, unreachable or
  // remote sibling sets a note and is left unmounted; nothing throws.
  async syncSiblings() {
    this.reconcile();
    for (const entry of this.config.context) if (entry.child) await this.syncSibling(entry);
    this.writeIndex();
    this.publishMounts();
  }

  async syncSibling(entry) {
    const status = this.state.get(entry.name);
    if (!status) return;
    status.syncing = true;
    try {
      const found = (this.lookup ? await this.lookup(entry.child) : { error: `no sibling child "${entry.child}"` }) ?? {};
      if (found.path) {
        if (this.mirror(entry, found)) status.synced_at = new Date().toISOString();
      } else {
        status.error = found.error || "";
        status.note = found.note || "";
        status.mount = "";
        status.commit = "";
        status.branch = "";
      }
      status.subject = "";
      status.date = "";
      if (status.error) this.log(`context "${entry.name}": ${status.error}`);
      else if (status.note) this.log(`context "${entry.name}": ${status.note}`);
    } catch {
      status.error = `sibling "${entry.child}" is unreachable`;
      status.note = "";
      status.mount = "";
      status.commit = "";
      status.branch = "";
      this.log(`context "${entry.name}": ${status.error}`);
    } finally {
      status.syncing = false;
    }
  }

  // Host agents read a sealed copy under this factory's context directory.
  // The sibling's state directory is not that path. A failed refresh keeps
  // the previous copy when it is still sealed.
  mirror(entry, found) {
    const status = this.state.get(entry.name);
    const local = join(this.dir, entry.name);
    try {
      const same = status.commit && status.commit === String(found.commit || "") && unsafe(local) === "";
      if (!same) installSnapshot(found.path, local, this.config.stateDir);
      status.mount = found.path;
      status.error = "";
      status.note = found.note || "";
      status.commit = found.commit || "";
      status.branch = "landed";
      return true;
    } catch {
      if (status.mount && unsafe(local) === "") {
        status.note = `sibling "${entry.child}" snapshot was not refreshed`;
        status.error = "";
      } else {
        status.mount = "";
        status.commit = "";
        status.branch = "";
        status.error = `sibling "${entry.child}" is unreachable`;
        status.note = "";
      }
      return false;
    }
  }

  // Paths the agent container bind-mounts read-only. Only declared siblings
  // that resolved on this machine are included. Docker mounts that snapshot
  // and nothing above it, so the live clone is not in the container.
  publishMounts() {
    const mounts = [];
    for (const entry of this.config.context) {
      const path = entry.child ? this.state.get(entry.name)?.mount : "";
      if (path) mounts.push({ name: entry.name, path });
    }
    const key = JSON.stringify(mounts);
    if (key === this.mountKey) return;
    this.mountKey = key;
    this.config.siblingMounts = mounts;
    this.onMounts?.();
  }

  async syncOne(entry) {
    if (entry.child) return this.syncSibling(entry);
    const status = this.state.get(entry.name);
    if (!status) return; // removed from the list since this round started
    const dir = join(this.dir, entry.name);
    status.syncing = true;
    try {
      if (!existsSync(join(dir, ".git"))) {
        await this.run(this.dir, "clone", "--quiet", "--no-checkout", "--", entry.source, dir);
      } else {
        await this.run(dir, "remote", "set-url", "origin", entry.source);
        await this.run(dir, "fetch", "--quiet", "--prune", "origin");
      }
      const branch = entry.branch || (await this.run(dir, "symbolic-ref", "--short", "refs/remotes/origin/HEAD").catch(() => "origin/main")).replace(/^origin\//, "");
      await this.run(dir, "checkout", "--quiet", "--force", "--detach", `origin/${branch}`);
      await this.run(dir, "clean", "-ffdq");
      const [commit, date, subject] = (await this.run(dir, "log", "-1", "--format=%H%n%cs%n%s")).split("\n");
      Object.assign(status, { commit, date, subject, branch, synced_at: new Date().toISOString(), error: "", note: "", mount: "" });
    } catch (error) {
      status.error = String(error.stderr || error.message).trim().split("\n").slice(-3).join(" ").slice(0, 400);
      this.log(`context "${entry.name}": ${status.error}`);
    } finally {
      status.syncing = false;
    }
  }

  // Refreshes every repository, one at a time, after dropping checkouts of
  // ones no longer listed. A call while one is running joins it, and runs
  // once more afterwards: the list may have changed in between.
  syncAll() {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      do {
        this.again = false;
        this.prepare();
        for (const entry of this.config.context) await this.syncOne(entry);
        this.reconcile();
        this.writeIndex();
        this.publishMounts();
      } while (this.again);
    })().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  // The list the workflows put in their prompts.
  writeIndex() {
    mkdirSync(this.config.handoffDir, { recursive: true });
    const lines = this.config.context.map((entry) => {
      const status = this.state.get(entry.name);
      if (entry.child) {
        const where = status.mount ? this.seenAt(entry.name) : "not mounted";
        const detail = status.error || status.note || (status.commit ? `landed at ${status.commit.slice(0, 10)}` : "not mounted yet");
        return `- ${entry.name}: ${where}, sibling child ${entry.child}, ${detail}`;
      }
      const at = status.commit ? `${status.branch} at ${status.commit.slice(0, 10)} (${status.date}: ${status.subject})` : "not checked out yet";
      return `- ${entry.name}: ${this.seenAt(entry.name)}, from ${entry.source}, ${at}`;
    });
    writeFileSync(join(this.config.handoffDir, "context.md"), lines.length ? `${lines.join("\n")}\n` : "");
  }

  list() {
    this.reconcile();
    return this.config.context.map((entry) => {
      const { mount, ...visible } = this.state.get(entry.name);
      return { name: entry.name, source: entry.source, path: entry.path, url: entry.url, child: entry.child || "", branch_saved: entry.branch, seen_at: this.seenAt(entry.name), mounted: Boolean(mount), ...visible };
    });
  }
}
