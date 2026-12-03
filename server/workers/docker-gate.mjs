// The one gate every local docker call goes through (run, create, stop, rm,
// inspect, version, info, ps, image). Each call has its own timeout and logs
// its command and how long it took; a call killed on its timeout also logs a
// kill-trace line. A stop or rm that times out marks Docker suspect: nothing
// is issued then except a `docker version` probe, at 5, 15, 30 and 60 s
// (then every 60 s), and the first probe that answers clears the state.
//
// A call is `(args) => Promise<{ ok, stdout, stderr, timedOut?, blocked? }>`;
// it never throws. Only `spawn` (the long-lived `docker run` client) can.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";

import { traceKill } from "../core/kill-trace.mjs";

// Milliseconds, by the docker subcommand.
export const TIMEOUTS = { version: 5000, info: 5000, stop: 40000, rm: 30000, inspect: 15000, create: 30000, ps: 15000, image: 15000, exec: 60000 };
const DEFAULT_TIMEOUT = 30000;
export const PROBE_BACKOFF = [5000, 15000, 30000, 60000];
// Only these, timing out, show that the daemon itself is wedged.
const SUSPECTING = new Set(["stop", "rm"]);
export const NOT_RESPONDING = "Docker is not responding";
// What the notice says when no container can start (the daemon hangs, or is suspect).
export const NOT_RESPONDING_NOTICE = `${NOT_RESPONDING}: no container can start. Restart Docker Desktop; running work continues in the container that is already up.`;
// The check after a start gave up: a probe and a trivial create, each short.
const CHECK_LIMIT = 10000;

// The command as logged: no environment values are ever in docker's arguments
// (`-e NAME` only), and a run is cut to its container name.
function describe(args) {
  const name = args.indexOf("--name");
  const text = args[0] === "run" && name > 0 ? `run --name ${args[name + 1]}` : args.join(" ");
  return `docker ${text.length > 160 ? `${text.slice(0, 160)}…` : text}`;
}

export class DockerGate {
  constructor({ program = "docker", log = () => {}, timeouts = {}, backoff = PROBE_BACKOFF } = {}) {
    this.program = program;
    this.log = log;
    this.timeouts = { ...TIMEOUTS, ...timeouts };
    this.backoff = backoff;
    // Set while suspect: { since, command }.
    this.suspect = null;
    this.probes = 0;
    this.nextProbeAt = 0;
    this.timer = null;
    this.probing = null;
    // Called when the daemon answers again after being suspect.
    this.onCleared = () => {};
  }

  timeoutFor(args) {
    return this.timeouts[args[0]] ?? DEFAULT_TIMEOUT;
  }

  // What the notice of I-0417 reads.
  state() {
    return {
      suspect: Boolean(this.suspect),
      since: this.suspect ? new Date(this.suspect.since).toISOString() : "",
      command: this.suspect?.command ?? "",
      next_probe_at: this.suspect ? new Date(this.nextProbeAt).toISOString() : "",
    };
  }

  // One bounded docker command. `input` is a stream or buffer piped to stdin
  // (the tar a `docker exec` extracts).
  async call(args, { timeoutMs, input } = {}) {
    if (this.suspect) {
      this.log(`${describe(args)} not issued: ${NOT_RESPONDING} since the ${this.suspect.command} that timed out`);
      return { ok: false, stdout: "", stderr: `${NOT_RESPONDING}; it is probed again soon`, blocked: true };
    }
    const result = await this.timed(args, timeoutMs ?? this.timeoutFor(args), input);
    if (result.timedOut && SUSPECTING.has(args[0])) this.markSuspect(describe(args));
    return result;
  }

  // Runs one command, logging it and how long it took.
  async timed(args, limit, input) {
    const started = Date.now();
    const result = await this.exec(args, limit, input);
    const took = Date.now() - started;
    const outcome = result.timedOut ? `timed out after ${limit / 1000} s and was killed` : result.ok ? "ok" : `failed: ${result.stderr.trim().split("\n")[0]}`;
    this.log(`${describe(args)}: ${outcome} (${took} ms)`);
    return result;
  }

  exec(args, limit, input) {
    return new Promise((done) => {
      let stdout = "";
      let stderr = "";
      let finished = false;
      let timedOut = false;
      let child;
      const settle = (result) => {
        if (finished) return;
        finished = true;
        clearTimeout(killer);
        clearTimeout(grace);
        done({ stdout, ...result });
      };
      let grace;
      const killer = setTimeout(() => {
        timedOut = true;
        if (child?.pid) traceKill(this.log, `docker gate (${describe(args)} past ${limit / 1000} s)`, child.pid, "SIGKILL");
        child?.kill("SIGKILL");
        // A killed client whose pipes stay open must not hold the caller.
        grace = setTimeout(() => settle({ ok: false, stderr: `${describe(args)} timed out after ${limit / 1000} s`, timedOut: true }), 1000);
      }, limit);
      try {
        child = spawn(this.program, args, { stdio: [input ? "pipe" : "ignore", "pipe", "pipe"] });
      } catch (error) {
        settle({ ok: false, stderr: error.message });
        return;
      }
      if (input) {
        child.stdin.on("error", () => {});
        if (typeof input.pipe === "function") {
          input.on("error", () => {});
          input.pipe(child.stdin);
        } else child.stdin.end(input);
      }
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.on("error", (error) => settle({ ok: false, stderr: error.message }));
      child.on("close", (code) => {
        if (timedOut) settle({ ok: false, stderr: `${describe(args)} timed out after ${limit / 1000} s`, timedOut: true });
        else settle({ ok: code === 0, stderr: stderr || (code === 0 ? "" : `exited with code ${code}`) });
      });
    });
  }

  // The long-lived `docker run` client: logged when it starts and when it
  // ends. The caller owns its lifetime (the start give-up, Worker.stop).
  // Throws while Docker is suspect: no container can start.
  spawn(args, options) {
    if (this.suspect) throw new Error(`${NOT_RESPONDING}: no container can start.`);
    const started = Date.now();
    const child = spawn(this.program, args, options);
    this.log(`${describe(args)}: client started`);
    child.once("exit", (code, sig) => this.log(`${describe(args)}: client ended after ${Math.round((Date.now() - started) / 1000)} s (${sig ? `signal ${sig}` : `code ${code}`})`));
    return child;
  }

  // After a start that gave up: does the daemon answer? A `docker version`,
  // then a trivial `docker create` of `image` (removed again). True, with
  // Docker marked suspect, when the version fails or the create hangs.
  async hung(image, labels = []) {
    if (this.suspect) return true;
    const name = `jaiph-factory-check-${randomBytes(3).toString("hex")}`;
    const version = await this.timed(["version", "--format", "{{.Server.Version}}"], Math.min(this.timeoutFor(["version"]), CHECK_LIMIT));
    if (!version.ok) {
      this.markSuspect("docker version");
      return true;
    }
    if (!image) return false;
    const created = await this.timed(["create", "--pull", "never", "--name", name, ...labels, image], Math.min(this.timeoutFor(["create"]), CHECK_LIMIT));
    if (created.timedOut) {
      this.markSuspect("docker create");
      return true;
    }
    if (created.ok) await this.timed(["rm", "-f", name], this.timeoutFor(["rm"]));
    return false;
  }

  // A start that gave up or exited: removes the container it created, with
  // its own timeout. After a give-up, also asks whether the daemon hangs.
  // True when Docker is not responding.
  async abandon(container, { gaveUp = false, image = "", labels = [] } = {}) {
    if (container) await this.call(["rm", "-f", container]);
    return gaveUp ? this.hung(image, labels) : Boolean(this.suspect);
  }

  markSuspect(command) {
    if (this.suspect) return;
    this.suspect = { since: Date.now(), command };
    this.probes = 0;
    this.log(`${NOT_RESPONDING}: ${command} timed out; no docker call is issued except a version probe until it answers`);
    this.schedule();
  }

  schedule() {
    clearTimeout(this.timer);
    const wait = this.backoff[Math.min(this.probes, this.backoff.length - 1)];
    this.nextProbeAt = Date.now() + wait;
    this.timer = setTimeout(() => void this.probe(), wait);
    this.timer.unref?.();
  }

  // The `docker version` probe. True when Docker answered (suspect cleared).
  probe() {
    if (!this.suspect) return Promise.resolve(true);
    this.probing ??= (async () => {
      clearTimeout(this.timer);
      const result = await this.timed(["version", "--format", "{{.Server.Version}}"], this.timeoutFor(["version"]));
      if (result.ok) {
        this.log(`${NOT_RESPONDING} cleared after ${Math.round((Date.now() - this.suspect.since) / 1000)} s`);
        this.suspect = null;
        this.probes = 0;
        this.onCleared();
        return true;
      }
      this.probes += 1;
      this.schedule();
      return false;
    })().finally(() => { this.probing = null; });
    return this.probing;
  }

  // Cancels the probe timer (the factory is stopping).
  close() {
    clearTimeout(this.timer);
  }
}

// For callers that have no Workers (the image check); silent.
export const sharedGate = new DockerGate();
