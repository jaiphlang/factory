// Clients for the work plane: `jaiph serve` processes exposing the defs in
// .jaiph/factory/flows/factory.jh of the factory's clone.
//
// Isolation "host": one local process runs every def.
// With policy.fallback "cursor", one more agent worker runs the same defs on
// the Cursor backend (a container under docker isolation). It starts the
// first time the usage gate hands work to Cursor.
//
// Isolation "docker": two workers.
//   - the agent worker is a container. It holds the agent key, sees the clone
//     read-only, and can write only to a scratch directory and the runs
//     directory. Agents run here.
//   - the host worker is a local process with no agent credentials. It runs
//     the scripts-only defs that write to the clone (sync, land, revert,
//     save_files, pull_into).

import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { join } from "node:path";

export class WorkerBusy extends Error {}

// Defs that write to the clone or hold a tracker token. They never run
// where agents run.
// claude_usage runs here too: a `claude setup-token` token can run agents
// but cannot see the plan's usage, so the probe reads it with the stored
// `claude` login on this machine.
export const HOST_DEFS = ["sync", "land", "revert", "pull_into", "save_files", "import_issues", "report_issue", "claude_usage"];
const AGENT_SECRETS = ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "CURSOR_API_KEY", "OPENAI_API_KEY"];
// The Cursor worker's backend. These win over agent.backend in factory.jh.
// --force is Cursor's counterpart of the Claude bypassPermissions flag the
// workflows set: agents run unattended in their scratch clone.
const CURSOR_ENV = { JAIPH_AGENT_BACKEND: "cursor", JAIPH_AGENT_CURSOR_FLAGS: "--force" };
const CURSOR_RECHECK_MS = 10 * 60 * 1000;

// The Cursor worker gets no Claude or OpenAI credentials.
function withoutClaude(env) {
  const out = {};
  for (const key of AGENT_SECRETS) if (key !== "CURSOR_API_KEY") out[key] = "";
  return out;
}

function freePort() {
  return new Promise((done, fail) => {
    const probe = createServer();
    probe.once("error", fail);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });
}

function exec(command, args) {
  return new Promise((done) => {
    execFile(command, args, { timeout: 30000 }, (error, stdout, stderr) => done({ ok: !error, stdout, stderr }));
  });
}

export class Worker {
  // role: "all" (host isolation), "host" (scripts only), "agent" (container),
  // or "fallback" (agent work on Cursor; a container under docker isolation).
  constructor(config, role, log = () => {}) {
    this.config = config;
    this.role = role;
    this.log = log;
    this.url = "";
    this.token = "";
    this.child = null;
    this.stopping = false;
    this.lines = [];
    this.restarts = 0;
    this.container = "";
  }

  get inContainer() {
    return this.role === "agent" || (this.role === "fallback" && this.config.isolation === "docker");
  }

  get label() {
    if (this.role === "fallback") return this.inContainer ? "Cursor worker (container)" : "Cursor worker";
    return this.role === "agent" ? "agent worker (container)" : this.role === "host" ? "host worker" : "worker";
  }

  // Translates a path under the handoff directory to what this worker sees.
  path(hostPath) {
    if (!this.inContainer) return hostPath;
    const { handoffDir } = this.config;
    return hostPath.startsWith(handoffDir) ? `/handoff${hostPath.slice(handoffDir.length)}` : hostPath;
  }

  remember(text) {
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      this.lines.push(line);
      if (this.lines.length > 200) this.lines.shift();
    }
  }

  localCommand() {
    const { config } = this;
    const [command, ...prefix] = config.jaiph;
    const env = {
      ...config.env,
      JAIPH_SERVE_TOKEN: this.token,
      JAIPH_RUNS_DIR: config.runsDir,
      JAIPH_SERVE_MAX_CONCURRENT: String(config.maxConcurrent),
      JAIPH_SERVE_EXPOSE_DOCS: "false",
    };
    // The control plane's own credentials are not the worker's business.
    delete env.FACTORY_TOKEN;
    if (this.role === "host") for (const key of AGENT_SECRETS) delete env[key];
    if (this.role === "fallback") Object.assign(env, CURSOR_ENV, withoutClaude(env));
    const oauth = env.CLAUDE_CODE_OAUTH_TOKEN ? "CLAUDE_CODE_OAUTH_TOKEN" : "CLAUDE_CODE_OAUTH_TOKEN=";
    if (config.demo && this.role !== "host") {
      // The cursor backend's custom-command mode pipes each prompt to a
      // program and reads its answer: a deterministic stand-in agent.
      env.JAIPH_AGENT_BACKEND = "cursor";
      env.JAIPH_AGENT_COMMAND = join(config.home, "demo", "fake-agent");
    }
    const args = [
      ...prefix,
      "serve",
      "--host", "127.0.0.1",
      "--port", "0",
      "--workspace", config.cloneDir,
      "--env", `FACTORY_SCRATCH=${config.scratchDir}`,
      "--env", `FACTORY_JAIPH=${config.jaiph.join(" ")}`,
      "--env", `FACTORY_CONTRACT=${config.contractFile}`,
      "--env", `FACTORY_USAGE_CMD=${config.usageCommand}`,
      "--env", oauth,
      "--env", env.GITHUB_TOKEN ? "GITHUB_TOKEN" : "GITHUB_TOKEN=",
      "--env", `FACTORY_GITHUB_API=${config.githubApi}`,
      config.entry,
    ];
    return { command, args, env, cwd: config.cloneDir };
  }

  async dockerCommand() {
    const { config } = this;
    this.port = await freePort();
    this.container = `jaiph-factory-${randomBytes(4).toString("hex")}`;
    const env = { ...config.env, JAIPH_SERVE_TOKEN: this.token };
    const pass = ["JAIPH_SERVE_TOKEN"];
    const secrets = this.role === "fallback" ? ["CURSOR_API_KEY"] : [...AGENT_SECRETS, "JAIPH_AGENT_MODEL"];
    for (const key of secrets) if (env[key]) pass.push(key);
    const cursor = this.role === "fallback" ? Object.entries(CURSOR_ENV).flatMap(([key, value]) => ["-e", `${key}=${value}`]) : [];
    const uid = typeof process.getuid === "function" ? `${process.getuid()}:${process.getgid()}` : "10001:10001";
    const args = [
      "run", "--rm", "--init",
      "--name", this.container,
      "--read-only",
      "--cap-drop", "ALL",
      "--security-opt", "no-new-privileges",
      "--pids-limit", "1024",
      ...(config.workerMemory ? ["--memory", config.workerMemory] : []),
      "--user", uid,
      "--tmpfs", "/tmp:exec,mode=1777,size=2g",
      "-p", `127.0.0.1:${this.port}:5247`,
      // The clone and the handoff directory are read-only: agents can read
      // the code and the patch they are given, and nothing else of ours.
      "-v", `${config.cloneDir}:/repo:ro`,
      "-v", `${config.handoffDir}:/handoff:ro`,
      "-v", `${config.scratchDir}:/scratch`,
      "-v", `${config.runsDir}:/runs`,
      // Related repositories: read-only, like the clone.
      ...(config.context.length ? ["-v", `${config.contextDir}:/context:ro`] : []),
      ...pass.flatMap((key) => ["-e", key]),
      ...cursor,
      "-e", `JAIPH_SERVE_MAX_CONCURRENT=${config.maxConcurrent}`,
      "-e", `FACTORY_USAGE_CMD=${config.demo ? "" : config.usageCommand}`,
      ...(config.demo ? ["-e", "FACTORY_DEMO=1"] : []),
      config.workerImage,
    ];
    return { command: "docker", args, env, cwd: config.stateDir };
  }

  async start() {
    this.stopping = false;
    this.token = randomBytes(24).toString("hex");
    const docker = this.inContainer;
    const { command, args, env, cwd } = docker ? await this.dockerCommand() : this.localCommand();

    this.url = await new Promise((resolveUrl, reject) => {
      const child = spawn(command, args, { cwd, env, stdio: ["ignore", "ignore", "pipe"] });
      this.child = child;
      let resolved = false;
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => {
        this.remember(chunk);
        const match = /listening on (http:\/\/[^\s]+?)\s/.exec(chunk);
        if (match && !resolved) {
          resolved = true;
          resolveUrl(docker ? `http://127.0.0.1:${this.port}` : match[1].replace(/\/+$/, ""));
        }
      });
      child.on("error", (error) => {
        if (!resolved) reject(new Error(`cannot start "${command}": ${error.message}`));
      });
      child.on("exit", (code) => {
        this.child = null;
        if (!resolved) {
          reject(new Error(`${this.label} exited with code ${code} before listening:\n${this.lines.slice(-15).join("\n")}`));
          return;
        }
        if (this.stopping) return;
        this.restarts += 1;
        this.log(`${this.label} exited with code ${code}; restarting`);
        setTimeout(() => {
          this.start().catch((error) => this.log(`${this.label} restart failed: ${error.message}`));
        }, Math.min(30000, 1000 * this.restarts));
      });
    });
    for (let attempt = 0; attempt < 60 && !(await this.health()); attempt += 1) {
      await new Promise((done) => setTimeout(done, 500));
    }
    this.log(`${this.label} listening on ${this.url}`);
  }

  async stop() {
    this.stopping = true;
    const child = this.child;
    if (!child) return;
    const container = this.container;
    await new Promise((done) => {
      // A second signal makes jaiph serve cancel in-flight runs.
      const again = setTimeout(() => child.kill("SIGTERM"), 3000);
      const force = setTimeout(() => {
        if (container) exec("docker", ["rm", "-f", container]);
        child.kill("SIGKILL");
      }, 8000);
      child.once("exit", () => {
        clearTimeout(again);
        clearTimeout(force);
        done();
      });
      child.kill("SIGTERM");
    });
  }

  // Used after the workflows change, so a container that cannot watch a
  // read-only mount for edits still picks them up.
  async restart() {
    await this.stop();
    await this.start();
  }

  async request(method, path, body, headers = {}) {
    if (!this.url) throw new Error(`${this.label} is not running`);
    const response = await fetch(`${this.url}${path}`, {
      method,
      headers: {
        ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      // Non-JSON error body; reported below.
    }
    if (response.status === 429) throw new WorkerBusy("worker is at its concurrency limit");
    if (!response.ok) {
      const message = json?.error?.message ?? text.slice(0, 300);
      const error = new Error(`${this.label} ${method} ${path}: ${response.status} ${message}`);
      error.status = response.status;
      throw error;
    }
    return json;
  }

  // Starts a run of `def`. The idempotency key makes a retried request after
  // a network error return the first run instead of starting a second one.
  invoke(def, args, idempotencyKey) {
    return this.request("POST", `/${def}`, args, { "idempotency-key": idempotencyKey });
  }

  async getRun(runId) {
    try {
      return await this.request("GET", `/runs/${runId}`);
    } catch (error) {
      if (error.status === 404) return null;
      throw error;
    }
  }

  cancel(runId) {
    return this.request("POST", `/runs/${runId}/cancel`);
  }

  async defs() {
    return (await this.request("GET", "/defs")).defs;
  }

  async health() {
    try {
      const response = await fetch(`${this.url}/healthz`, { signal: AbortSignal.timeout(4000) });
      return response.ok ? await response.json() : null;
    } catch {
      return null;
    }
  }
}

// Routes each def to the worker allowed to run it.
export class Workers {
  constructor(config, log = () => {}) {
    this.config = config;
    this.log = log;
    this.docker = config.isolation === "docker";
    this.host = new Worker(config, this.docker ? "host" : "all", log);
    this.agent = this.docker ? new Worker(config, "agent", log) : this.host;
    this.fallback = null;
    this.cursor = { ok: false, detail: "not checked yet", at: 0 };
    this.checkingCursor = null;
  }

  // Starts the Cursor worker once; later calls return at once.
  async startFallback() {
    if (this.fallback?.url) return;
    this.fallback ??= new Worker(this.config, "fallback", this.log);
    this.fallbackStarting ??= this.fallback.start().finally(() => { this.fallbackStarting = null; });
    await this.fallbackStarting;
  }

  // Whether Cursor can run agents: an API key, or under host isolation a
  // stored `cursor-agent login`. Answers from the last check and rechecks in
  // the background every ten minutes.
  cursorLogin(now = Date.now()) {
    if (this.config.demo || this.config.env.CURSOR_API_KEY) return { ok: true, detail: "" };
    if (this.docker) return { ok: false, detail: "Set CURSOR_API_KEY when you start the factory: the Cursor worker runs in a container and cannot use a stored login." };
    if (now - this.cursor.at > CURSOR_RECHECK_MS && !this.checkingCursor) {
      this.checkingCursor = exec("cursor-agent", ["status"]).then(({ ok, stdout }) => {
        const loggedIn = ok && /logged in/i.test(stdout) && !/not logged in/i.test(stdout);
        this.cursor = { ok: loggedIn, at: Date.now(), detail: loggedIn ? "" : "cursor-agent is not logged in here. Run cursor-agent login, or set CURSOR_API_KEY." };
      }).finally(() => { this.checkingCursor = null; });
    }
    return this.cursor;
  }

  for(def) {
    return HOST_DEFS.includes(def) ? this.host : this.agent;
  }

  byRole(role) {
    if (role === "fallback") {
      if (!this.fallback) throw new Error("the Cursor worker is not running");
      return this.fallback;
    }
    return role === "host" ? this.host : this.agent;
  }

  roleOf(def) {
    return HOST_DEFS.includes(def) ? "host" : "agent";
  }

  async start() {
    await this.host.start();
    if (this.docker) await this.agent.start();
  }

  async stop() {
    const all = this.docker ? [this.host, this.agent] : [this.host];
    if (this.fallback) all.push(this.fallback);
    await Promise.all(all.map((worker) => worker.stop()));
  }

  get restarts() {
    return this.host.restarts + (this.docker ? this.agent.restarts : 0) + (this.fallback?.restarts ?? 0);
  }

  get lines() {
    const lines = this.docker ? [...this.host.lines.slice(-20), ...this.agent.lines.slice(-20)] : this.host.lines;
    return this.fallback ? [...lines, ...this.fallback.lines.slice(-20)] : lines;
  }
}
