// An agent worker on another machine, started over ssh (experimental). Only
// a factory whose factory.json sets "worker_host" uses this file; a local
// worker never loads ssh. Each attempt reads worker_host and worker_ssh from
// factory.json again, checks the pinned host key (host-key.mjs), checks the
// worker image (Docker isolation) or jaiph (host isolation) on the host, then
// copies the clone to a read-only mirror there (remote-home.mjs), starts the
// same `docker run` or `jaiph serve` a local agent worker runs there, reached
// through an ssh tunnel (tunnel.mjs). Credentials go over ssh's stdin into the worker's environment, never onto a command line. When
// any step fails the worker is down with one plain sentence, and Workers
// tries again after 5 s, then 10, 20, 40 and at most every 60 s.

import { execFile, spawn } from "node:child_process";
import { readFileSync } from "node:fs";

import { AGENT_SECRETS, IMPORT_UNLOCK, dockerCommand, localCommand } from "./commands.mjs";
import { stopOrphans } from "./containers.mjs";
import { HostKeys } from "./host-key.mjs";
import { commandArgs, hostName, knownName, remoteCommand, sshPort, tunnelArgs, validateWorkerHost, validateWorkerSsh } from "./ssh-args.mjs";
import { Tunnel, freePort } from "./tunnel.mjs";
import { RemoteHome } from "./remote-home.mjs";

// Runs on the host: reads KEY=value lines from stdin up to a blank line into
// the environment, starts the worker, and stops it when ssh's stdin closes
// (the factory stopped it, or the connection dropped).
export const WRAPPER = [
  'while IFS= read -r line && [ -n "$line" ]; do export "$line"; done',
  'exec 3<&0',
  '"$@" </dev/null &',
  'pid=$!',
  '(cat <&3 >/dev/null 2>&1; kill "$pid" 2>/dev/null) >/dev/null 2>&1 &',
  'watch=$!',
  'exec 3<&-',
  'wait "$pid"',
  'code=$?',
  'kill "$watch" 2>/dev/null',
  'exit "$code"',
].join("\n");

// The environment the worker gets in host isolation. Grants of other keys
// (a tracker token) are made empty: they stay on this machine.
const PROCESS_KEYS = ["JAIPH_SERVE_TOKEN", "JAIPH_RUNS_DIR", "JAIPH_SERVE_MAX_CONCURRENT", "JAIPH_SERVE_EXPOSE_DOCS", "JAIPH_PROMPT_RETRY_DELAYS", ...Object.keys(IMPORT_UNLOCK), ...AGENT_SECRETS, "JAIPH_AGENT_MODEL"];
// What ssh itself needs from this machine's environment: no credential of ours.
const SSH_ENV = ["PATH", "HOME", "USER", "LOGNAME", "SSH_AUTH_SOCK", "LANG", "LC_ALL", "TMPDIR"];

export function sshEnv(env) {
  return Object.fromEntries(SSH_ENV.filter((key) => env[key] !== undefined).map((key) => [key, env[key]]));
}

// The KEY=value lines ssh's stdin carries, ended by a blank line.
function envInput(env, keys) {
  const lines = keys.filter((key) => env[key]).map((key) => {
    if (/[\n\r\0]/.test(env[key])) throw new Error(`${key} holds a line break, so it cannot be handed to the remote worker`);
    return `${key}=${env[key]}`;
  });
  return `${[...lines, ""].join("\n")}\n`;
}

// `docker run ...` as a local agent container runs it. Its `-e KEY` (no
// value) arguments take KEY from the environment, which stdin sets.
export function remoteDocker({ args, env }) {
  const keys = args.filter((arg, index) => args[index - 1] === "-e" && !arg.includes("="));
  return { args: ["docker", ...args], input: envInput(env, keys) };
}

// `jaiph serve ...` as a local process runs it, on `port`.
export function remoteProcess({ command, args, env }, port) {
  const out = args.map((arg, index) => {
    if (args[index - 1] === "--port") return String(port);
    if (args[index - 1] === "--env" && !arg.includes("=") && !PROCESS_KEYS.includes(arg)) return `${arg}=`;
    return arg;
  });
  return { args: [command, ...out], input: envInput(env, PROCESS_KEYS) };
}

// worker_host and worker_ssh as factory.json says now; the values read at
// start when the file cannot be read. Throws a plain reason when invalid.
export function readSettings(config) {
  let raw = { worker_host: config.workerHost, worker_ssh: config.workerSsh };
  try {
    if (config.configFile) raw = JSON.parse(readFileSync(config.configFile, "utf8"));
  } catch {
    // Keep the values from start.
  }
  try {
    const host = validateWorkerHost(String(raw.worker_host ?? "").trim());
    const extra = validateWorkerSsh(raw.worker_ssh);
    return { host, extra, port: sshPort(extra) };
  } catch (error) {
    throw Object.assign(new Error(`factory.json is refused for the remote worker: ${error.message}`), { reason: "settings" });
  }
}

function run(program, args, { env, input } = {}) {
  return new Promise((done) => {
    const child = execFile(program, args, { env, timeout: 60000 }, (error, stdout, stderr) =>
      done({ ok: !error, code: error?.code, missing: error?.code === "ENOENT", stdout: String(stdout ?? ""), stderr: String(stderr ?? "") }));
    child.stdin?.on("error", () => {});
    child.stdin?.end(input ?? "");
  });
}

const firstLine = (text) => text.split("\n").map((line) => line.trim()).find(Boolean) ?? "";

export class RemoteWorker extends RemoteHome {
  constructor(config, log = () => {}, keys = new HostKeys(config)) {
    super(config, "agent", log);
    this.keys = keys;
    // The programs it runs; tests put stand-ins here.
    this.programs = { ssh: "ssh", keyscan: "ssh-keyscan" };
    this.backoff = { first: 5000, max: 60000 };
    this.failures = 0;
    // What the last attempt found wrong: settings, ssh, untrusted, changed,
    // auth, unreachable, docker, image or jaiph; "" while it runs.
    this.reason = "";
    this.settings = null;
    this.tunnel = null;
    this.starting = null;
  }

  get host() {
    return this.settings?.host ?? this.config.workerHost;
  }

  get label() {
    return `agent worker on ${this.host}`;
  }

  // A container sees the handoff directory at /handoff; a process, where
  // the host keeps it.
  path(hostPath) {
    return this.config.isolation === "docker" ? super.path(hostPath) : this.mapPath(hostPath);
  }

  // Workers.revive starts it again with backoff; the watchdog leaves it alone.
  get down() {
    return false;
  }

  // How long after a failed attempt the next one starts.
  get retryMs() {
    return Math.min(this.backoff.max, this.backoff.first * 2 ** Math.max(0, this.failures - 1));
  }

  start() {
    this.starting ??= this.attempt().finally(() => { this.starting = null; });
    return this.starting;
  }

  async attempt() {
    this.closeTunnel();
    try {
      this.settings = readSettings(this.config);
      await this.preflight();
      await super.start();
    } catch (error) {
      this.failed(error);
      throw new Error(this.error);
    }
    this.failures = 0;
    this.reason = "";
  }

  failed(error) {
    const before = this.error;
    if (error.reason) {
      this.reason = error.reason;
      this.error = error.message;
    } else {
      this.reason = "start";
      this.error ||= `The ${this.label} could not start: ${firstLine(error.message)}`;
    }
    this.failures += 1;
    // Retry now during this attempt: the next one is due at once, once.
    this.triedAt = this.immediate ? 0 : Date.now();
    this.immediate = false;
    // Said once per new reason; the status keeps the current one.
    if (this.error !== before) this.log(this.error);
  }

  // One ssh command on the host. `args` are quoted for its shell.
  ssh(args, input) {
    const { host, extra } = this.settings;
    return run(this.programs.ssh, commandArgs(this.keys.file, extra, host, remoteCommand(args)), { env: sshEnv(this.config.env), input });
  }

  // ssh to the host with a pipe on stdin, for copying files there.
  sshStream(args) {
    const { host, extra } = this.settings;
    return spawn(this.programs.ssh, commandArgs(this.keys.file, extra, host, remoteCommand(args)), { env: sshEnv(this.config.env), stdio: ["pipe", "ignore", "pipe"] });
  }

  // One docker command on the host, for stopping containers (containers.mjs):
  // a failure is an answer, never a throw.
  async docker(args) {
    try {
      this.settings ??= readSettings(this.config);
      return await this.ssh(["docker", ...args]);
    } catch (error) {
      return { ok: false, stdout: "", stderr: error.message };
    }
  }

  // Before the worker starts: the host key is pinned, the host answers, and
  // the image (or jaiph) is there. Throws with a plain reason.
  async preflight() {
    const { host, port } = this.settings;
    const name = knownName(host, port);
    this.keys.ensure();
    if (!this.keys.pinned(name)) {
      const print = await this.keys.scan(this.programs.keyscan, sshEnv(this.config.env), host, port);
      throw plain("untrusted", `The host key of ${hostName(host)} is not accepted yet. Compare ${print} with the host's own fingerprint, then accept it in Settings.`);
    }
    const docker = this.config.isolation === "docker";
    const image = this.config.workerImage;
    const result = await this.ssh(docker
      ? ["docker", "image", "inspect", "--format", "{{.Id}}", image]
      : ["sh", "-c", 'command -v "$1" >/dev/null 2>&1 || exit 127', "check", this.config.jaiph[0]]);
    if (!result.ok) throw await this.explain(result, docker, image);
    if (docker) await stopOrphans((args) => this.docker(args), this.config, this.log);
    await this.prepareHome();
  }

  async explain(result, docker, image) {
    const { host, port } = this.settings;
    const why = firstLine(result.stderr);
    if (result.missing) return plain("ssh", `ssh is not installed on this machine, so the ${this.label} cannot start. Install the OpenSSH client.`);
    if (/host key verification failed|identification has changed|host key for .* has changed/i.test(result.stderr)) {
      const print = await this.keys.scan(this.programs.keyscan, sshEnv(this.config.env), host, port).catch(() => "");
      return plain("changed", `The host key of ${hostName(host)} does not match the accepted one. If the host was rebuilt, compare ${print || "its new fingerprint"} with the host's own, then accept it in Settings.`);
    }
    if (/permission denied/i.test(result.stderr)) return plain("auth", `${host} refused the ssh login (${why}). Give this machine's key access there, or name a key with -i in worker_ssh.`);
    if (result.code === 255) return plain("unreachable", `Cannot reach ${host} over ssh${why ? ` (${why})` : ""}. Check worker_host in factory.json and that the host is up.`);
    if (docker && /no such (image|object)/i.test(result.stderr)) return plain("image", `The worker image ${image} is not on ${host}: build or pull it there.`);
    if (docker) return plain("docker", `Docker does not answer on ${host}${why ? ` (${why})` : ""}. Install or start Docker there.`);
    return plain("jaiph", `${this.config.jaiph[0]} is not on the PATH of ${host}: install jaiph there.`);
  }

  // Called by launch: the local command, run on the host through ssh, with
  // the tunnel to its port open first.
  async dockerCommand(root) {
    const docker = this.config.isolation === "docker";
    let remote;
    if (docker) {
      remote = remoteDocker(this.remapDocker(await dockerCommand(this, root)));
    } else {
      this.port = await freePort();
      remote = remoteProcess(this.remapProcess(localCommand(this, root)), this.port);
    }
    await this.openTunnel();
    const { host, extra } = this.settings;
    const args = commandArgs(this.keys.file, extra, host, remoteCommand(["sh", "-c", WRAPPER, "jaiph-factory-worker", ...remote.args]));
    return { command: this.programs.ssh, args, env: sshEnv(this.config.env), cwd: this.config.stateDir, input: remote.input };
  }

  async openTunnel() {
    const { host, extra } = this.settings;
    this.tunnel = new Tunnel({
      program: this.programs.ssh,
      args: tunnelArgs(this.keys.file, extra, host, this.port, this.port),
      env: sshEnv(this.config.env),
      port: this.port,
      log: this.log,
      backoff: this.backoff,
      keep: () => !this.stopping && Boolean(this.child),
    });
    await this.tunnel.open();
  }

  closeTunnel() {
    this.tunnel?.close();
    this.tunnel = null;
  }

  async launch(root, flows) {
    try {
      await super.launch(root, flows);
    } catch (error) {
      this.closeTunnel();
      throw error;
    }
  }

  async stop() {
    await super.stop();
    this.closeTunnel();
  }

  // What Settings shows: the host, the extra ssh arguments, and its key.
  info() {
    let settings = null;
    let error = "";
    try {
      settings = readSettings(this.config);
    } catch (problem) {
      error = problem.message;
    }
    const name = settings ? knownName(settings.host, settings.port) : "";
    return {
      host: settings?.host ?? String(this.config.workerHost),
      ssh: settings?.extra ?? [],
      settings_error: error,
      key: { accepted: name ? this.keys.pinned(name) : "", offered: name ? this.keys.offered(name) : "" },
      state: this.running ? "up" : this.reason || "starting",
    };
  }
}

function plain(reason, message) {
  return Object.assign(new Error(message), { reason });
}
