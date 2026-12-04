// The chaos run's world: a bare origin repository, a developer who commits
// to it directly, and N factories, each a real control plane in its own
// process group with its own state, run journal and checkout of the origin.
// Only local processes and git: no Docker, no network beyond loopback.

import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, chmodSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { initRepository } from "../server/workspace/index.mjs";

const IDENTITY = ["-c", "user.name=chaos", "-c", "user.email=chaos@example.invalid", "-c", "commit.gpgsign=false"];

export function git(cwd, ...args) {
  return execFileSync("git", [...IDENTITY, ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export function tryGit(cwd, ...args) {
  try {
    return git(cwd, ...args);
  } catch {
    return null;
  }
}

export const isAncestor = (cwd, older, newer) => tryGit(cwd, "merge-base", "--is-ancestor", older, newer) !== null;

// Every "chaos-..." marker line in the tree of `rev`, from every file.
export function markers(cwd, rev) {
  const out = tryGit(cwd, "grep", "-h", "-e", "^chaos-", rev, "--");
  return out ? out.split("\n").filter(Boolean) : [];
}

// The bare origin and a developer checkout that pushes to it. The origin
// refuses anything but a fast-forward, as a protected branch would.
export class Origin {
  constructor(root, policy) {
    this.dir = join(root, "origin.git");
    this.dev = join(root, "dev");
    git(root, "init", "--quiet", "--bare", "--initial-branch", "main", this.dir);
    git(this.dir, "config", "receive.denyNonFastForwards", "true");
    git(this.dir, "config", "receive.denyDeletes", "true");
    git(root, "clone", "--quiet", this.dir, this.dev);
    git(this.dev, "checkout", "--quiet", "-b", "main");
    writeFileSync(join(this.dev, "README.md"), "# Chaos\n\nA scratch repository for the chaos run.\n");
    initRepository(this.dev, { check: "test -s README.md" });
    const configFile = join(this.dev, ".jaiph", "factory", "factory.json");
    const config = JSON.parse(readFileSync(configFile, "utf8"));
    writeFileSync(configFile, `${JSON.stringify({ ...config, policy: { ...config.policy, ...policy } }, null, 2)}\n`);
    git(this.dev, "add", "-A");
    git(this.dev, "commit", "--quiet", "-m", "Initial commit with Jaiph Factory");
    git(this.dev, "push", "--quiet", "origin", "main");
    this.heads = [this.head()];
  }

  head() {
    return git(this.dir, "rev-parse", "main");
  }

  // Records the head when it moved, for the fast-forward check.
  observe() {
    const head = this.head();
    if (head !== this.heads.at(-1)) this.heads.push(head);
    return head;
  }

  // A commit made outside any factory: appends a marker line and pushes.
  commit(key, file) {
    git(this.dev, "pull", "--quiet", "--ff-only", "origin", "main");
    appendFileSync(join(this.dev, file), `chaos-commit ${key}\n`);
    git(this.dev, "add", "--", file);
    git(this.dev, "commit", "--quiet", "-m", `Independent change ${key}`);
    git(this.dev, "push", "--quiet", "origin", "main");
    this.observe();
    return git(this.dev, "rev-parse", "HEAD");
  }
}

// One factory: `bin/factory start` on its own checkout of the origin, in its
// own process group so a kill takes its `jaiph serve` worker and every run
// with it, as a crash or a power cut would.
export class FactoryProcess {
  constructor({ name, root, origin, home, env }) {
    this.name = name;
    this.dir = join(root, name);
    this.home = home;
    this.workspace = join(this.dir, "workspace");
    this.stateDir = join(this.dir, "state");
    this.cloneDir = join(this.stateDir, "clone");
    this.log = join(this.dir, "factory.log");
    this.child = null;
    this.base = "";
    this.starts = 0;
    mkdirSync(this.dir, { recursive: true });
    git(this.dir, "clone", "--quiet", origin.dir, this.workspace);
    const agent = join(this.dir, "agent");
    writeFileSync(agent, `#!/bin/sh\nexec "${process.execPath}" "${join(home, "chaos", "agent.mjs")}" "${join(root, "run.json")}" "${name}"\n`);
    chmodSync(agent, 0o755);
    this.env = {
      ...env,
      FACTORY_STATE: this.stateDir,
      FACTORY_RUNS: join(this.dir, "runs"),
      JAIPH_AGENT_BACKEND: "cursor",
      JAIPH_AGENT_COMMAND: agent,
      // A change to an issue outside the store fails the factory, so the
      // invariants catch it (docs/ledger-store.md).
      FACTORY_LEDGER_GUARD: "throw",
    };
  }

  get alive() {
    return Boolean(this.child) && this.child.exitCode === null && this.child.signalCode === null;
  }

  // Starts the control plane and waits until it serves its API.
  start(timeoutMs = 60000) {
    this.starts += 1;
    const out = openSync(this.log, "a");
    const child = spawn(process.execPath, [join(this.home, "bin", "factory"), "start", "--workspace", this.workspace, "--isolation", "host"], {
      env: this.env,
      detached: true,
      stdio: ["ignore", out, "pipe"],
    });
    this.child = child;
    this.base = "";
    return new Promise((done, fail) => {
      const timer = setTimeout(() => fail(new Error(`${this.name} did not start within ${timeoutMs / 1000}s; see ${this.log}`)), timeoutMs);
      let seen = "";
      child.stderr.on("data", (chunk) => {
        const text = chunk.toString();
        writeFileSync(this.log, text, { flag: "a" });
        if (this.base) return;
        seen += text;
        const port = /open http:\/\/[^:]+:(\d+)/.exec(seen)?.[1];
        if (port) {
          this.base = `http://127.0.0.1:${port}`;
          clearTimeout(timer);
          done();
        }
      });
      child.once("exit", (code, signal) => {
        if (this.base) return;
        clearTimeout(timer);
        fail(new Error(`${this.name} exited while starting (${signal ?? code}); see ${this.log}`));
      });
    });
  }

  // SIGKILL to the whole process group: no handler runs, nothing is flushed.
  kill(signal = "SIGKILL") {
    if (!this.child) return;
    try {
      process.kill(-this.child.pid, signal);
    } catch {
      // Already gone.
    }
    this.base = "";
  }

  async stop() {
    if (!this.alive) return this.kill();
    this.kill("SIGTERM");
    const exited = new Promise((done) => this.child.once("exit", done));
    await Promise.race([exited, new Promise((done) => setTimeout(done, 5000))]);
    this.kill();
  }

  async api(path, body) {
    if (!this.base) throw new Error(`${this.name} is down`);
    const response = await fetch(`${this.base}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${this.name} ${path}: ${response.status} ${text.slice(0, 200)}`);
    return JSON.parse(text);
  }

  // What the invariants read: status and issues, from the API.
  async read() {
    const [status, list] = [await this.api("/api/status"), await this.api("/api/issues")];
    return { status, issues: list.issues };
  }
}
