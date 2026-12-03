// One `jaiph serve` process: a local process or the agent container. It
// starts from the clone's workflows, or from the last good ones when those
// do not load (fallback.mjs), restarts after a crash, and answers requests.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";

import { selfTrace, traceKill } from "../core/kill-trace.mjs";
import { redactRun } from "../core/ship-env.mjs";
import { abandonStart, dockerCommand, localCommand, noteFailure } from "./commands.mjs";
import { DockerGate, NOT_RESPONDING_NOTICE, sharedGate } from "./docker-gate.mjs";
import { alive, descendants, signal } from "./procs.mjs";
import { checkoutLastGood, cloneFlows, flowsTree, loadError, readLastGood, recordGood } from "./fallback.mjs";

export { DockerGate, NOT_RESPONDING_NOTICE };

export class WorkerBusy extends Error {}

// AbortSignal.timeout rejects with TimeoutError, sometimes as the fetch
// error's cause. The 15s limit stays on the call itself.
function callTimedOut(error) {
  const text = `${error?.message ?? ""} ${error?.cause?.message ?? ""}`;
  return error?.name === "TimeoutError" || error?.cause?.name === "TimeoutError" || /aborted due to timeout/i.test(text);
}

// Whether Docker has `image` on this machine. Nothing is pulled.
export async function imageExists(image, gate = sharedGate) {
  return (await gate.call(["image", "inspect", "--format", "{{.Id}}", image])).ok;
}

export class Worker {
  // role: "all" (host isolation), "host" (scripts only), or "agent" (container).
  constructor(config, role, log = () => {}, gate = sharedGate) {
    this.config = config;
    this.role = role;
    this.log = log;
    // Every local docker call goes through it (docker-gate.mjs).
    this.gate = gate;
    // A container an earlier factory process started and this one took over:
    // it has no docker client here, only a port and a token.
    this.adopted = false;
    this.url = "";
    this.token = "";
    this.child = null;
    this.stopping = false;
    this.lines = [];
    this.restarts = 0;
    this.restarting = false; // exited, waiting to start again
    this.timer = null; // that restart, until it has run
    this.startError = "";
    this.container = "";
    // Why the last start failed, in one sentence; "" once it runs.
    this.error = "";
    this.triedAt = 0;
    // Failed starts in a row, and the wait until the next try (0 once it runs).
    this.failures = 0;
    this.backoffMs = 0;
    // Set while serving the last good workflows: { commit, failed, tree, error },
    // or the shipped ones: { shipped: true, commit: "", failed, tree, error }.
    this.fallback = null;
    // Set while a running worker keeps its old defs because the changed
    // workflows did not load: { error, tree }.
    this.reloadFailed = null;
  }

  // Gone with nothing bringing it back: it was listening, then exited, and
  // its own restart failed. The watchdog starts it again (watchdog.mjs).
  get down() {
    return this.restarts > 0 && !this.child && !this.stopping && !this.timer;
  }

  get label() {
    return this.role === "agent" ? "agent worker (container)" : this.role === "host" ? "host worker" : "worker";
  }

  get running() {
    return Boolean(this.url && (this.child || this.adopted));
  }

  // Translates a path under the handoff directory to what this worker sees.
  path(hostPath) {
    if (this.role !== "agent") return hostPath;
    const { handoffDir } = this.config;
    return hostPath.startsWith(handoffDir) ? `/handoff${hostPath.slice(handoffDir.length)}` : hostPath;
  }

  remember(text) {
    const clean = redactRun(text, this.config.shipSecrets ?? []);
    for (const line of clean.split("\n")) {
      if (!line.trim()) continue;
      this.lines.push(line);
      if (this.lines.length > 200) this.lines.shift();
    }
  }

  localCommand(root = this.config.cloneDir, flows) {
    return localCommand(this, root, flows);
  }

  dockerCommand(root = this.config.cloneDir) {
    return dockerCommand(this, root);
  }

  // A running worker reloads changed workflows by itself; when they do not
  // load it keeps the defs it had (fallback.mjs records the good ones).
  watchReload(chunk) {
    if (this.fallback) return;
    const failed = chunk.indexOf("reload failed");
    if (failed >= 0) {
      const text = chunk.slice(failed).replace(/^reload failed[^:]*:\s*/, "");
      this.reloadFailed = { error: loadError(text.split("\n")) || text.trim(), tree: flowsTree(this.config) };
    } else if (chunk.includes("sources reloaded")) {
      this.reloadFailed = null;
      recordGood(this.config, this.role, cloneFlows(this.config).commit);
    }
  }

  // Starts from the clone's workflows. When they do not load, starts from
  // the last commit whose workflows did, if they differ. A local worker with
  // no such commit serves this installation's shipped workflows, for the
  // host defs only, so a sync can still bring a fix in.
  async start() {
    this.stopping = false;
    this.adopted = false;
    this.triedAt = Date.now();
    const clone = cloneFlows(this.config);
    try {
      await this.launch(this.config.cloneDir);
    } catch (error) {
      this.error = this.role === "agent" && !this.connector?.facts.overNetwork && (this.gate.suspect || error.dockerHung)
        ? NOT_RESPONDING_NOTICE
        : `The ${this.label} could not start: ${error.summary || error.message.split("\n")[0]}`.replace(/[\s:.]*$/, ".");
      if (this.stopping) throw error;
      const failed = { failed: clone.commit, tree: clone.tree, error: error.summary || error.message };
      const good = await this.startLastGood(clone);
      if (good) this.fallback = { ...failed, commit: good };
      else if (await this.startShipped()) this.fallback = { ...failed, commit: "", shipped: true };
      else {
        noteFailure(this);
        throw error;
      }
      this.error = "";
      this.failures = this.backoffMs = 0;
      return;
    }
    this.error = "";
    this.failures = this.backoffMs = 0;
    this.fallback = null;
    this.reloadFailed = null;
    recordGood(this.config, this.role, clone.commit);
  }

  // The last good commit, when its workflows started; else "".
  async startLastGood(clone) {
    const good = readLastGood(this.config)[this.role] ?? "";
    if (!good || flowsTree(this.config, good) === clone.tree) return "";
    this.log(`${this.label} could not load the workflows at ${clone.commit.slice(0, 10)}; serving the last good ones, ${good.slice(0, 10)}`);
    try {
      await this.launch(checkoutLastGood(this.config, good));
      return good;
    } catch (error) {
      this.log(`${this.label} could not start the last good workflows either: ${error.message}`);
      return "";
    }
  }

  // True when the shipped workflows started. Never in the agent container:
  // agent work waits for workflows of this repository.
  async startShipped() {
    if (this.role === "agent" || this.stopping) return false;
    this.log(`${this.label} has no workflows of this repository that load; serving the shipped ones for the host defs`);
    try {
      await this.launch(this.config.cloneDir, this.config.shippedFlows ?? `${this.config.home}/flows`);
      return true;
    } catch (error) {
      this.log(`${this.label} could not start the shipped workflows either: ${error.message}`);
      return false;
    }
  }

  // Starts `jaiph serve` on the workflows under `root` (or in `flows`, for a
  // local worker) and waits until it answers.
  async launch(root, flows) {
    const launched = Date.now();
    this.token = randomBytes(24).toString("hex");
    this.url = "";
    const docker = this.role === "agent";
    const { command, args, env, cwd, input } = docker ? await this.dockerCommand(root) : this.localCommand(root, flows);
    const attempt = [];

    this.url = await new Promise((resolveUrl, reject) => {
      // A remote worker (remote.mjs) passes `input` on stdin and leaves it open.
      const options = { cwd, env, stdio: [input === undefined ? "ignore" : "pipe", "ignore", "pipe"] };
      const child = command === "docker" ? this.gate.spawn(args, options) : spawn(command, args, options);
      this.child = child;
      if (input !== undefined) { child.stdin.on("error", () => {}); child.stdin.write(input); }
      let resolved = false;
      let gaveUp = false;
      const giveUp = setTimeout(() => { if (!resolved) { gaveUp = true; this.send(child, "SIGKILL", "worker.launch give-up"); } }, this.config.startGiveUpMs ?? 120000); // serve lists past runs first
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => {
        const clean = redactRun(chunk, this.config.shipSecrets ?? []);
        this.remember(clean);
        if (!resolved) attempt.push(...clean.split("\n"));
        else this.watchReload(clean);
        const match = /listening on (http:\/\/[^\s]+?)\s/.exec(chunk);
        if (match && !resolved) {
          resolved = true;
          clearTimeout(giveUp);
          resolveUrl(docker ? `http://127.0.0.1:${this.port}` : match[1].replace(/\/+$/, ""));
        }
      });
      child.on("error", (error) => {
        clearTimeout(giveUp);
        // A process that never spawned may emit no exit.
        if (!resolved && this.child === child) this.child = null;
        if (!resolved) reject(new Error(`cannot start "${command}": ${error.message}`));
      });
      this.log(`${this.label} started: serve pid=${child.pid}; the factory is ${selfTrace()}`);
      child.on("exit", (code, sig) => {
        clearTimeout(giveUp);
        if (sig) this.log(`${this.label} (pid ${child.pid}) exited on ${sig}${this.stopping ? " after the factory stopped it" : ", not sent by this worker's stop; match the pid in a kill-trace line"}`);
        if (this.child === child) this.child = null;
        if (!resolved) {
          const error = new Error(`${this.label} exited with code ${code} before listening:\n${loadError(attempt) || "(no output)"}`);
          error.summary = loadError(attempt).split("\n")[0];
          void abandonStart(this, error, gaveUp).then(reject);
          return;
        }
        if (this.stopping || this.child) return;
        this.restarts += 1;
        this.restarting = true;
        this.log(`${this.label} exited with code ${code}; restarting`);
        const timer = setTimeout(() => {
          this.start().catch((error) => {
            this.startError = error.message;
            this.log(`${this.label} restart failed: ${error.message}`);
          }).finally(() => {
            this.restarting = false;
            if (this.timer === timer) this.timer = null;
          });
        }, Math.min(30000, 1000 * this.restarts));
        this.timer = timer;
      });
    });
    for (let attempt = 0; attempt < 60 && !(await this.health()); attempt += 1) {
      await new Promise((done) => setTimeout(done, 500));
    }
    this.startError = "";
    this.log(`${this.label} listening on ${this.url}, ready ${((Date.now() - launched) / 1000).toFixed(1)} s after launch`);
  }

  // Signals the serve child, with a kill-trace line naming the caller.
  send(child, sig, caller) {
    if (child.pid) traceKill(this.log, caller, child.pid, sig);
    child.kill(sig);
  }

  // Ends the serve child, and the container with it unless told otherwise.
  // `escalate: false` (a container the caller already stopped through
  // Docker): one more SIGTERM, a bounded wait, then give up; no `docker rm -f`
  // and no SIGKILL. `release: true` (a container that holds a live run): only
  // the `docker run` client is killed, which does not signal the container.
  async stop({ escalate = true, release = false } = {}) {
    this.stopping = true;
    clearTimeout(this.timer);
    this.timer = null;
    this.restarting = false;
    const child = this.child;
    if (!child) return;
    const container = this.container;
    const pid = child.pid;
    const known = new Set();
    const harvest = () => {
      if (pid) for (const kid of descendants(pid)) known.add(kid);
      for (const root of [...known]) for (const kid of descendants(root)) known.add(kid);
    };
    const killKnown = () => {
      harvest();
      for (const kid of known) if (alive(kid)) signal(kid, "SIGKILL", this.log, "worker.stop descendant");
    };
    if (release) {
      if (child.exitCode !== null || child.signalCode !== null) return;
      await new Promise((done) => {
        child.once("exit", done);
        this.log(`${this.label}: the factory stops; container ${container} holds live runs and keeps running`);
        this.send(child, "SIGKILL", "worker.stop release");
      });
      return;
    }
    harvest();
    await new Promise((done) => {
      if (child.exitCode !== null || child.signalCode !== null) return done();
      // A second signal makes jaiph serve cancel in-flight runs.
      const again = setTimeout(() => this.send(child, "SIGTERM", "worker.stop second"), 3000);
      const force = setTimeout(() => {
        if (!escalate) {
          this.log(`${this.label}: the docker client of ${container} did not end within 15 s; left as it is`);
          return done();
        }
        if (container) {
          this.log(`kill-trace: worker.stop (${selfTrace()}) runs docker rm -f ${container}`);
          void this.gate.call(["rm", "-f", container]);
        }
        this.send(child, "SIGKILL", "worker.stop force");
        killKnown();
      }, escalate ? 8000 : 15000);
      child.once("exit", () => {
        clearTimeout(again);
        clearTimeout(force);
        done();
      });
      this.send(child, "SIGTERM", "worker.stop");
    });
    killKnown();
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && [...known].some(alive)) {
      await new Promise((wait) => setTimeout(wait, 20));
    }
  }

  // Used after the workflows change, so a container that cannot watch a
  // read-only mount for edits still picks them up.
  async restart() {
    await this.stop();
    await this.start();
  }

  async request(method, path, body, headers = {}) {
    if (!this.url) throw new Error(this.error || `${this.label} is not running`);
    let response;
    let text;
    try {
      response = await fetch(`${this.url}${path}`, {
        method,
        headers: {
          ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
      text = await response.text();
    } catch (error) {
      // Name the call. A bare abort line hides which worker, method and path.
      if (!callTimedOut(error)) throw error;
      const failure = new Error(`${this.label} timed out on ${method} ${path}: ${error.cause?.message ?? error.message}`);
      failure.timeout = true;
      throw failure;
    }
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
