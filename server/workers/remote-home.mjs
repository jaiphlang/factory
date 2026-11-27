// Where a remote agent worker keeps its files, on the host: the read-only
// mirror of the factory's clone, the handoff files, the scratch clones and
// the run journals. Only the mirror and the handoff files travel from here
// (over ssh, as a tar); scratch and runs are created there and stay there.
// The factory reads runs through the worker's API (workspace/remote-runs.mjs).
//
// Each HEAD of the clone gets its own mirror directory, named by the commit:
// <base>/mirror/<commit>. A directory is never changed once it is complete,
// so a run that started on it keeps its tree when the clone moves on. A new
// worker (and so every new run) starts on the newest; an old directory is
// removed only when no worker serving a run has it mounted (prune).

import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";

import { Worker } from "./worker.mjs";

// Runs on the host: `copy.sh <dir> <mode>`, a tar on stdin.
//   mirror:  <dir> is filled and made read-only, then marked complete with
//            <dir>.done. A complete one is left as it is; what an earlier,
//            broken copy left in an unmarked one is cleared first.
//   overlay: the files are added over what is there.
export const COPY_SCRIPT = [
  'dir=$1; mode=$2',
  'if [ "$mode" = mirror ] && [ -e "$dir.done" ]; then cat >/dev/null; exit 0; fi',
  'mkdir -p "$dir" || exit 1',
  'chmod -R u+w "$dir" 2>/dev/null',
  'if [ "$mode" = mirror ]; then find "$dir" -mindepth 1 -maxdepth 1 -exec rm -rf {} + || exit 1; fi',
  'tar -xf - -C "$dir" || exit 1',
  'if [ "$mode" = mirror ]; then chmod -R a-w "$dir" && : > "$dir.done"; fi',
].join("\n");

// Runs on the host: `prune.sh <mirror root> <name>...` removes every mirror
// directory whose name is not listed.
export const PRUNE_SCRIPT = [
  'root=$1; shift',
  'for d in "$root"/*; do',
  '  [ -d "$d" ] || continue',
  '  n=${d##*/}',
  '  case " $* " in *" $n "*) continue;; esac',
  '  chmod -R u+w "$d" 2>/dev/null; rm -rf "$d" "$d.done"',
  'done',
].join("\n");

// Creates the factory's directories on the host and prints the base.
export const HOME_SCRIPT = 'base="$HOME/.jaiph-factory/$1"; mkdir -p "$base/mirror" "$base/handoff" "$base/scratch" "$base/runs" && printf %s "$base"';

const COPY_TIMEOUT_MS = 10 * 60000;

// `path` moved under `from` to `to`; any other path as it is.
export function moved(path, pairs) {
  for (const [from, to] of pairs) {
    if (path === from) return to;
    if (path.startsWith(`${from}/`)) return `${to}${path.slice(from.length)}`;
  }
  return path;
}

// `docker run` arguments with the mounts that hold the clone, the handoff
// files, the scratch clones and the runs pointed at the host's directories.
// Other mounts keep their paths.
export function rewriteDockerArgs(args, pairs) {
  return args.map((arg, index) => {
    if (args[index - 1] !== "-v") return arg;
    const colon = arg.indexOf(":");
    if (colon < 0) return arg;
    return `${moved(arg.slice(0, colon), pairs)}${arg.slice(colon)}`;
  });
}

// A `jaiph serve` argument or `KEY=value` with a path in it, moved.
function rewriteWord(word, pairs) {
  const match = /^([A-Z][A-Z0-9_]*)=(.*)$/s.exec(word);
  return match ? `${match[1]}=${moved(match[2], pairs)}` : moved(word, pairs);
}

export function rewriteProcess({ command, args, env }, pairs) {
  return {
    command,
    args: args.map((arg) => rewriteWord(arg, pairs)),
    env: Object.fromEntries(Object.entries(env).map(([key, value]) => [key, typeof value === "string" ? rewriteWord(value, pairs) : value])),
  };
}

// The HEAD of the clone, or "" when it cannot be read.
function headOf(dir) {
  return new Promise((done) => {
    execFile("git", ["-C", dir, "rev-parse", "HEAD"], { timeout: 20000 }, (error, stdout) => done(error ? "" : String(stdout).trim()));
  });
}

const plain = (message) => Object.assign(new Error(message), { reason: "mirror" });

export class RemoteHome extends Worker {
  constructor(config, role, log) {
    super(config, role, log);
    // The factory's directory on the host, once known.
    this.base = "";
    // The HEAD last copied, its directory, and the directory the running
    // worker has mounted (the two differ once the clone moved on).
    this.mirrored = "";
    this.mirrorDir = "";
    this.mounted = "";
    // The runs started on this worker, for a replacement to wait for.
    this.invoked = new Set();
    this.queue = Promise.resolve();
    // The program that packs a directory; a stand-in in tests.
    this.tar = "tar";
  }

  get remote() {
    return true;
  }

  // What the host's directories are called, for this factory.
  get pairs() {
    const { cloneDir, handoffDir, scratchDir, runsDir } = this.config;
    return this.base
      ? [[cloneDir, this.mirrorDir || `${this.base}/mirror`], [handoffDir, `${this.base}/handoff`], [scratchDir, `${this.base}/scratch`], [runsDir, `${this.base}/runs`]]
      : [];
  }

  // Finds the base on the host, creates the directories and copies the
  // clone and the handoff files. Throws a plain reason.
  async prepareHome() {
    const id = createHash("sha256").update(String(this.config.stateDir)).digest("hex").slice(0, 12);
    const found = await this.ssh(["sh", "-c", HOME_SCRIPT, "jaiph-factory-home", id]);
    const base = found.stdout.trim();
    if (!found.ok || !base.startsWith("/")) throw plain(`The directories for the agent worker could not be made on ${this.host}: ${found.stderr.trim().split("\n")[0] || "no home directory"}.`);
    this.base = base;
    this.mirrored = "";
    this.mirrorDir = "";
    await this.mirror();
    await this.sendHandoff();
  }

  mapPath(path) {
    return moved(path, this.pairs);
  }

  remapDocker(command) {
    this.mounted = this.mirrorDir;
    return { ...command, args: rewriteDockerArgs(command.args, this.pairs) };
  }

  remapProcess(command) {
    this.mounted = this.mirrorDir;
    return rewriteProcess(command, this.pairs);
  }

  // Copies the clone into the mirror directory of its HEAD, unless that is
  // the one this worker has. One copy at a time; a caller waits for the one
  // in flight. The directory a running worker has mounted is not touched.
  mirror() {
    const run = async () => {
      const head = await headOf(this.config.cloneDir);
      if (head && head === this.mirrored) return false;
      const dir = `${this.base}/mirror/${head || `unversioned-${Date.now().toString(36)}`}`;
      await this.copy(this.config.cloneDir, dir, "mirror");
      this.mirrored = head;
      this.mirrorDir = dir;
      return true;
    };
    this.queue = this.queue.then(run, run);
    return this.queue;
  }

  // Whether the clone has moved past the mirror this worker has mounted.
  async behind() {
    const head = await headOf(this.config.cloneDir);
    return Boolean(head) && head !== this.mirrored;
  }

  // Removes the mirror directories not named in `keep` (directory names).
  async prune(keep) {
    if (!this.base) return;
    await this.ssh(["sh", "-c", PRUNE_SCRIPT, "jaiph-factory-prune", `${this.base}/mirror`, ...keep]);
  }

  sendHandoff() {
    return this.copy(this.config.handoffDir, `${this.base}/handoff`, "overlay");
  }

  // `tar` of `source` into `target` on the host, through ssh's stdin.
  copy(source, target, mode) {
    if (!existsSync(source)) return Promise.resolve();
    return new Promise((done, fail) => {
      const remote = this.sshStream(["sh", "-c", COPY_SCRIPT, "jaiph-factory-copy", target, mode]);
      const pack = spawn(this.tar, ["-cf", "-", "-C", source, "."], { stdio: ["ignore", "pipe", "pipe"] });
      let text = "";
      const codes = {};
      const settle = () => {
        if (!("pack" in codes) || !("remote" in codes)) return;
        clearTimeout(timer);
        if (codes.pack === 0 && codes.remote === 0) return done();
        const why = text.trim().split("\n").find(Boolean) ?? `exit code ${codes.remote || codes.pack}`;
        fail(plain(`The ${mode === "mirror" ? "clone" : "handoff files"} could not be copied to ${this.host}: ${why}.`));
      };
      const timer = setTimeout(() => { pack.kill("SIGKILL"); remote.kill("SIGKILL"); }, COPY_TIMEOUT_MS);
      for (const child of [pack, remote]) child.stderr.on("data", (chunk) => { if (text.length < 2000) text += chunk; });
      pack.on("error", (error) => { text += error.message; codes.pack = 1; settle(); });
      remote.on("error", (error) => { text += error.message; codes.remote = 1; settle(); });
      pack.on("exit", (code) => { codes.pack = code ?? 1; settle(); });
      remote.on("exit", (code) => { codes.remote = code ?? 1; settle(); });
      remote.stdin.on("error", () => {});
      pack.stdout.pipe(remote.stdin);
    });
  }

  // The handoff files are current before an agent starts. The mirror is not
  // changed here: Workers.invoke starts a new worker when the clone moved.
  async invoke(def, args, key) {
    await this.sendHandoff();
    return super.invoke(def, args, key);
  }

  // One GET on the worker's API, as bytes. `until`: stop reading after this
  // many ms and keep what came (a journal still being written). `limit`:
  // stop at this many bytes and say so. Returns null on a 404. A connection
  // that fails throws an error with `timeout` set, the way a call that got
  // no answer does, so the caller leaves the run alone.
  async rawGet(path, { limit = 2_000_000, until = 8000 } = {}) {
    if (!this.url) throw Object.assign(new Error(this.error || `${this.label} is not running`), { timeout: true });
    const chunks = [];
    let size = 0;
    let truncated = false;
    let timer;
    try {
      const response = await fetch(`${this.url}${path}`, {
        headers: this.token ? { authorization: `Bearer ${this.token}` } : {},
        signal: AbortSignal.timeout(until + 5000),
      });
      if (response.status === 404) return null;
      if (!response.ok) throw Object.assign(new Error(`${this.label} GET ${path}: ${response.status}`), { status: response.status });
      const reader = response.body.getReader();
      const late = new Promise((wake) => { timer = setTimeout(() => wake({ done: true }), until); });
      for (;;) {
        const { value, done } = await Promise.race([reader.read(), late]);
        if (done) break;
        size += value.length;
        if (size > limit) { truncated = true; break; }
        chunks.push(value);
      }
      reader.cancel().catch(() => {});
    } catch (error) {
      if (error.status) throw error;
      throw Object.assign(new Error(`${this.label} did not answer ${path}: ${error.cause?.message ?? error.message}`), { timeout: true });
    } finally {
      clearTimeout(timer);
    }
    return { data: Buffer.concat(chunks), truncated };
  }
}
