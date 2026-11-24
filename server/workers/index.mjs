// Clients for the work plane: `jaiph serve` processes exposing the defs in
// factory.jh of the workflows directory (config.flowsRel) of the clone.
//
// Isolation "host": one local process runs every def.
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

import { declaredEnv, flowsDir, grantedKeys, missingGrants } from "./grants.mjs";

export class WorkerBusy extends Error {}

// Defs that write to the clone or hold a tracker token. They never run
// where agents run.
// capacity runs here too: a `claude setup-token` token can run agents but
// cannot see the plan's usage, so the reading uses the stored `claude` and
// `cursor-agent` logins on this machine.
export const HOST_DEFS = ["sync", "land", "revert", "pull_into", "save_files", "import_issues", "report_issue", "capacity", "land_merge"];
const AGENT_SECRETS = ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "CURSOR_API_KEY", "OPENAI_API_KEY"];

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

// The worker does not receive this factory's token, a child factory's, or the parent's.
// A token_env value is stripped here. A token added in Settings is not in
// the environment at all; it stays in the ledger.
function workerEnv(config, extra = {}) {
  const env = { ...config.env, ...extra };
  delete env.FACTORY_TOKEN;
  // What a worker starts is not supervised by our launcher.
  delete env.FACTORY_SUPERVISED;
  for (const child of [...(config.children ?? []), config.parent].filter(Boolean)) if (child.token_env) delete env[child.token_env];
  return env;
}

// Whether Docker has `image` on this machine. Nothing is pulled.
export async function imageExists(image) {
  return (await exec("docker", ["image", "inspect", "--format", "{{.Id}}", image])).ok;
}

export class Worker {
  // role: "all" (host isolation), "host" (scripts only), or "agent" (container).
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
    this.restarting = false; // exited, waiting to start again
    this.container = "";
  }

  get label() {
    return this.role === "agent" ? "agent worker (container)" : this.role === "host" ? "host worker" : "worker";
  }

  // Translates a path under the handoff directory to what this worker sees.
  path(hostPath) {
    if (this.role !== "agent") return hostPath;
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
    const env = workerEnv(config, {
      JAIPH_SERVE_TOKEN: this.token,
      JAIPH_RUNS_DIR: config.runsDir,
      JAIPH_SERVE_MAX_CONCURRENT: String(config.maxConcurrent),
      JAIPH_SERVE_EXPOSE_DOCS: "false",
    });
    // Agent credentials stay off the host worker: it only runs scripts.
    if (this.role === "host") for (const key of AGENT_SECRETS) delete env[key];
    const oauth = env.CLAUDE_CODE_OAUTH_TOKEN ? "CLAUDE_CODE_OAUTH_TOKEN" : "CLAUDE_CODE_OAUTH_TOKEN=";
    if (config.demo && this.role === "all") {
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
      "--env", `FACTORY_CURSOR_CMD=${config.cursorCommand}`,
      "--env", oauth,
      "--env", env.GITHUB_TOKEN ? "GITHUB_TOKEN" : "GITHUB_TOKEN=",
      "--env", `FACTORY_GITHUB_API=${config.githubApi}`,
      "--env", `FACTORY_CHAOS_CMD=${config.chaosCommand}`,
    ];
    // Keys newer workflows declare that this installation does not grant yet.
    for (const key of missingGrants(flowsDir(config), grantedKeys(args))) args.push("--env", `${key}=`);
    args.push(config.entry);
    return { command, args, env, cwd: config.cloneDir };
  }

  async dockerCommand() {
    const { config } = this;
    this.port = await freePort();
    this.container = `jaiph-factory-${randomBytes(4).toString("hex")}`;
    const env = workerEnv(config, { JAIPH_SERVE_TOKEN: this.token });
    const pass = ["JAIPH_SERVE_TOKEN"];
    for (const key of [...AGENT_SECRETS, "JAIPH_AGENT_MODEL"]) if (env[key]) pass.push(key);
    const uid = typeof process.getuid === "function" ? `${process.getuid()}:${process.getgid()}` : "10001:10001";
    const args = [
      // A missing image fails the start; it is never pulled in its place.
      "run", "--rm", "--init", "--pull", "never",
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
      // Related repositories: read-only, like the clone. Mounted even when
      // none is listed, so one added while the factory runs is seen too.
      "-v", `${config.contextDir}:/context:ro`,
      // The factory's own files come from this installation; the image holds
      // only the toolchain, so a new grant or contract needs no rebuild.
      "-v", `${join(config.home, "docker", "worker-entrypoint.sh")}:/opt/factory/worker-entrypoint.sh:ro`,
      "-v", `${join(config.home, "contract.json")}:/opt/factory/contract.json:ro`,
      "-v", `${join(config.home, "demo")}:/opt/factory/demo:ro`,
      ...pass.flatMap((key) => ["-e", key]),
      "-e", `JAIPH_SERVE_MAX_CONCURRENT=${config.maxConcurrent}`,
      "-e", `FACTORY_ENTRY=/repo/${config.flowsRel}/factory.jh`,
      "-e", `FACTORY_USAGE_CMD=${config.demo ? "" : config.usageCommand}`,
      "-e", `FACTORY_DECLARED_ENV=${declaredEnv(flowsDir(config)).join(" ")}`,
      ...(config.demo ? ["-e", "FACTORY_DEMO=1"] : []),
      config.workerImage,
    ];
    return { command: "docker", args, env, cwd: config.stateDir };
  }

  async start() {
    this.stopping = false;
    this.token = randomBytes(24).toString("hex");
    const docker = this.role === "agent";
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
        this.restarting = true;
        this.log(`${this.label} exited with code ${code}; restarting`);
        setTimeout(() => {
          this.start().catch((error) => this.log(`${this.label} restart failed: ${error.message}`));
        }, Math.min(30000, 1000 * this.restarts));
      });
    });
    for (let attempt = 0; attempt < 60 && !(await this.health()); attempt += 1) {
      await new Promise((done) => setTimeout(done, 500));
    }
    this.restarting = false;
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
    this.docker = config.isolation === "docker";
    this.host = new Worker(config, this.docker ? "host" : "all", log);
    this.agent = this.docker ? new Worker(config, "agent", log) : this.host;
    // Agent containers replaced while they had runs in flight. Each keeps
    // serving those runs (worker.runs) until they settle, then stops.
    this.retired = [];
  }

  for(def) {
    return HOST_DEFS.includes(def) ? this.host : this.agent;
  }

  // The names of the agent credentials the agent workers get.
  agentCredentials() {
    return AGENT_SECRETS.filter((key) => this.config.env[key]);
  }

  // The worker serving an active run: an agent run started before the
  // workflows changed stays on the container that started it.
  byRun(entry) {
    if (entry?.role === "host") return this.host;
    return this.retired.find((worker) => worker.runs.has(entry?.run_id)) ?? this.agent;
  }

  // A fresh agent container for changed workflows. Runs in flight (`running`)
  // finish on the old one, which retire() stops once they all settle.
  async refreshAgent(running) {
    if (running.length === 0) {
      await this.agent.restart();
      return;
    }
    const fresh = new Worker(this.config, "agent", this.agent.log);
    await fresh.start();
    const old = this.agent;
    old.runs = new Set(running);
    this.retired.push(old);
    this.agent = fresh;
  }

  // Stops the replaced containers whose runs have all settled.
  async retire(active) {
    const ids = new Set(active.map((entry) => entry.run_id));
    for (const worker of [...this.retired]) {
      if ([...worker.runs].some((id) => ids.has(id))) continue;
      this.retired.splice(this.retired.indexOf(worker), 1);
      await worker.stop();
    }
  }

  roleOf(def) {
    return HOST_DEFS.includes(def) ? "host" : "agent";
  }

  async start() {
    const image = this.config.workerImage;
    if (this.docker && !(await imageExists(image))) {
      throw new Error(`the worker image ${image} is not on this machine; build or pull it, or clear the worker image in Settings (factory.json "worker_image") or FACTORY_WORKER_IMAGE`);
    }
    await this.host.start();
    if (this.docker) await this.agent.start();
  }

  imageExists(image) {
    return imageExists(image);
  }

  async stop() {
    await Promise.all(this.docker ? [this.host.stop(), this.agent.stop(), ...this.retired.map((worker) => worker.stop())] : [this.host.stop()]);
  }

  get restarting() { return this.host.restarting || (this.docker && this.agent.restarting); }
  get restarts() { return this.host.restarts + (this.docker ? this.agent.restarts : 0); }

  get lines() {
    return this.docker ? [...this.host.lines.slice(-20), ...this.agent.lines.slice(-20)] : this.host.lines;
  }
}
