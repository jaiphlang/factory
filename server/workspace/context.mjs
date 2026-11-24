// Related repositories: other codebases agents may read while they work on
// this one, but never change. Listed in factory.json:
//
//   "context": [
//     { "name": "chaincode", "path": "~/work/chaincode" },
//     { "name": "sdk", "url": "git@gitlab.com:acme/sdk.git", "branch": "main" }
//   ]
//
// The factory keeps its own checkout of each under state/context/<name>,
// at the newest commit of the branch, and refreshes it on a timer. Agents
// see them read-only (/context/<name> in Docker isolation). The list, with
// where each one is and which commit it is at, is written to
// state/handoff/context.md, which the workflows put in their prompts.

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const git = promisify(execFile);
const NAME = /^[a-z0-9][a-z0-9_-]{0,40}$/;
// Plain transports only: no ext:: or fd:: helpers that run commands.
const GIT_ENV = { GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "file:git:http:https:ssh" };

// Checks one factory.json entry and resolves its source. The entry's own
// path or url is kept as written, for the Resources page to edit.
export function validateContext(entry, workspace) {
  if (!NAME.test(entry?.name ?? "")) throw new Error(`context name must be lowercase letters, digits, "-" or "_": "${entry?.name}"`);
  const { name } = entry;
  if (Boolean(entry.path) === Boolean(entry.url)) throw new Error(`context "${name}" needs exactly one of "path" or "url"`);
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
    this.reconcile();
  }

  // Follows the list in config.context, which a save from the Resources
  // page changes while the factory runs: new names get a fresh status, and
  // removed ones are forgotten.
  reconcile() {
    const names = new Set(this.config.context.map((entry) => entry.name));
    for (const name of this.state.keys()) if (!names.has(name)) this.state.delete(name);
    for (const name of names) {
      if (!this.state.has(name)) this.state.set(name, { commit: "", subject: "", date: "", synced_at: null, error: "", syncing: false });
    }
  }

  // Where an agent sees a repository.
  seenAt(name) {
    return this.config.isolation === "docker" ? `/context/${name}` : join(this.dir, name);
  }

  // Creates the directories before the workers start (Docker mounts them),
  // and removes checkouts of repositories no longer listed.
  prepare() {
    this.reconcile();
    mkdirSync(this.dir, { recursive: true });
    for (const name of readdirSync(this.dir)) {
      if (!this.state.has(name)) rmSync(join(this.dir, name), { recursive: true, force: true });
    }
    for (const name of this.state.keys()) mkdirSync(join(this.dir, name), { recursive: true });
    this.writeIndex();
  }

  async run(cwd, ...args) {
    const { stdout } = await git("git", args, { cwd, env: { ...process.env, ...GIT_ENV }, timeout: 10 * 60 * 1000, maxBuffer: 4 * 1024 * 1024 });
    return stdout.trim();
  }

  async syncOne(entry) {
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
      Object.assign(status, { commit, date, subject, branch, synced_at: new Date().toISOString(), error: "" });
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
      const at = status.commit ? `${status.branch} at ${status.commit.slice(0, 10)} (${status.date}: ${status.subject})` : "not checked out yet";
      return `- ${entry.name}: ${this.seenAt(entry.name)}, from ${entry.source}, ${at}`;
    });
    writeFileSync(join(this.config.handoffDir, "context.md"), lines.length ? `${lines.join("\n")}\n` : "");
  }

  list() {
    this.reconcile();
    return this.config.context.map((entry) => ({ name: entry.name, source: entry.source, path: entry.path, url: entry.url, branch_saved: entry.branch, seen_at: this.seenAt(entry.name), ...this.state.get(entry.name) }));
  }
}
