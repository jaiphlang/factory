// A connector is where the agent worker runs: a local process, a local Docker
// container, or a host over ssh. The factory reaches the worker through one
// interface, so another place (a sandbox service, docs/sandboxing.md) is one
// more connector, not another set of checks in Workers.
//
//   start()        starts the worker; resolves { url, token, label }.
//   stop({drain})  ends it. With `drain`, an idle container is stopped and
//                  one that holds a live run keeps running for the next
//                  factory process to adopt.
//   health()       { up: true }, or { up: false, reason, retryAt }: one
//                  sentence on why it is down and when (ms since the epoch)
//                  the next start is tried.
//   info()         what Settings shows about it, or null when it shows nothing.
//   put(name, dir, mode) copies dir into the worker at /inputs/<name>.
//                  "replace" (the default) deletes the older copy first.
//                  "overlay" adds the files and deletes nothing: a run uses
//                  it while another already holds the handoff, so the first
//                  keeps its files. The tree is then root-owned and sealed,
//                  so the agent cannot write or delete it. A replace, an
//                  overlay and a remove restore owner write first: the
//                  container drops every capability, so root cannot unlink
//                  a mode-555 directory. The name handoff is also visible
//                  at /handoff, the path workflows already read.
//   remove(name)   deletes that copy, including when the run failed, after
//                  restoring owner write. It runs when the last run holding
//                  that handoff has ended.
//   facts          { keepsRuns, deletesRuns, needsHostKey,
//                    survivesFactoryRestart, sharesRunsDirectory }:
//                  keepsRuns: runs sit in a store private to the worker (a
//                  container's tmpfs); deletesRuns: the factory deletes a
//                  settled run from the worker; needsHostKey: the place's
//                  key must be accepted first; survivesFactoryRestart: it
//                  keeps running when the factory stops; sharesRunsDirectory:
//                  it writes the factory's own runs directory.
//
// The three connectors wrap the existing workers and add nothing to them:
// ProcessConnector (host isolation), DockerConnector (Worker running
// docker), SshConnector (RemoteWorker, RemoteHome and the tunnel). Only the
// agent worker has one; the host worker has none. Handoff files go through
// put and remove (inputs.mjs). Other bind mounts and the ssh mirror stay
// inputs of the wrapped worker. A connector is attached to the worker as
// `worker.connector` by attachConnector, called where the workers are made
// (index.mjs), so worker.mjs does not know about connectors.
//
// Nothing in Workers (index.mjs) or the code around it asks whether the agent
// worker is `remote`, `docker` or `split`: it calls the connector or reads its
// facts. What stays, and why:
//   - makeAgent, hostRole, agentKeys (below) read the configuration to choose
//     the connector. That choice is the one place that has to know the kinds.
//   - keepsRuns / runsViaApi (commands.mjs) fall back to the configuration for
//     a worker made without a connector (tests, and the role "host" worker,
//     which has none); with a connector they read `facts`.
//   - dockerCommand (commands.mjs) builds the container's other bind mounts
//     (clone, scratch, context, archive). Handoff files are put(), not a mount.
//     RemoteWorker keeps the ssh mirror of the clone.
//   - Workers.split is `agent !== host`, and Workers.remote is
//     `facts.overNetwork`: derived, kept because tests read them.
//   - dockerBack and revive read the worker's own `retryMs` / `backoffMs`
//     (the ssh worker spaces its attempts itself); they check no kind.
// Beyond the five facts above a connector states: overNetwork (reached through
// a tunnel: a silent worker may be unreachable rather than gone, and a run lost
// there is failed, not run again) and freshOnChange (it reads workflows and
// mounts when it starts, so a change needs a fresh worker).
// The ssh connector also owns the mirror's moves (beforeRun, afterRetire,
// refresh), retryNow and trust; the docker connector owns the image check at
// start, the notice for a Docker that does not answer, and the drain at stop.

import { NOT_RESPONDING_NOTICE } from "./docker-gate.mjs";
import { holdsLiveRun } from "./drain.mjs";
import { imageReady, seedKey, stopContainer } from "./containers.mjs";
import { HostKeys } from "./host-key.mjs";
import { PARTIAL_WORK } from "./partial-work.mjs";
import { copyReadOnly, dropContainer, dropSshDir, localInput, putContainer, putSshDir, removeLocal, sshRunner } from "./inputs.mjs";
import { RemoteWorker } from "./remote.mjs";
import { Worker } from "./worker.mjs";

export { RemoteWorker };

const RETRY_MS = 60000;

// `ctx` is the Workers that made the worker: its docker call, log, keys and
// the runs in flight. Without one (a worker made alone) the docker call is the
// worker's gate and no run is live.
class Connector {
  constructor(worker, facts, ctx = null) {
    this.worker = worker;
    this.ctx = ctx;
    this.facts = Object.freeze({ needsHostKey: false, survivesFactoryRestart: false, overNetwork: false, freshOnChange: false, ...facts });
  }

  async start() {
    await this.worker.start();
    const { url, token, label } = this.worker;
    return { url, token, label };
  }

  stop() {
    return this.worker.stop();
  }

  health() {
    const { worker } = this;
    if (worker.running) return { up: true };
    const reason = worker.error || `The ${worker.label} is not running.`;
    // triedAt 0: a retry was asked for (retryNow, Docker answering again).
    const retryAt = worker.triedAt ? worker.triedAt + (worker.retryMs ?? (worker.backoffMs || RETRY_MS)) : Date.now();
    return { up: false, reason, retryAt };
  }

  info() {
    return null;
  }

  // One docker command on the machine that runs the worker's container.
  // `input` is piped to its stdin (the tar put extracts).
  docker(args, input) {
    return (this.ctx?.gate ?? this.worker.gate).call(args, input ? { input } : {});
  }

  put() {
    throw new Error("This worker has nowhere to put files.");
  }

  // The partial work of `issue`'s scratch clones, [{ name, base, diff }], or
  // null when the factory reads its own scratch directory (factory/budget.mjs).
  async partialWork() {
    return null;
  }

  async remove() {}

  // Said in place of a down worker's own reason while Docker does not answer.
  notice() {
    return "";
  }

  // Before an agent run starts, after a retired worker stopped, after a
  // landing moved the clone: the ssh mirror needs all three.
  async beforeRun() {}
  async afterRetire() {}
  async refresh() {
    return false;
  }

  // Next attempt due at once. False when it is not waiting to try again.
  retryNow() {
    return false;
  }

  trust() {
    throw new Error("This factory has no remote worker host.");
  }
}

// Host isolation: the agent worker is the one local process that runs every def.
export class ProcessConnector extends Connector {
  constructor(worker, ctx) {
    super(worker, { keepsRuns: false, deletesRuns: false, sharesRunsDirectory: true }, ctx);
  }

  // The agent process reads <state>/handoff itself (host isolation has no
  // sandbox). This copy is the read-only tree put() promises.
  put(name, dir, mode = "replace") {
    copyReadOnly(dir, localInput(this.worker.config, name), mode);
  }

  remove(name) {
    removeLocal(this.worker.config, name);
  }
}

// Docker isolation: the agent worker is a local container. Its runs stay in
// the container (and are deleted once copied) unless FACTORY_WORKER_RUNS=mount.
export class DockerConnector extends Connector {
  constructor(worker, ctx) {
    const own = worker.config?.workerRuns === "api";
    super(worker, { keepsRuns: own, deletesRuns: own, sharesRunsDirectory: !own, survivesFactoryRestart: true, freshOnChange: true }, ctx);
  }

  // The image must be on this machine and Docker must answer (containers.mjs).
  async start() {
    if (this.ctx) await imageReady(this.ctx, this.worker);
    return super.start();
  }

  // An idle container is stopped through Docker (`docker stop`, never -f); one
  // with a live run is let go of by ending only its `docker run` client, so
  // the next process adopts it. A stop Docker fails also leaves the container.
  async stop({ drain = false } = {}) {
    const { worker } = this;
    if (!drain || !worker.container) return worker.stop();
    const ctx = this.ctx ?? { runDocker: (args) => worker.gate.call(args), log: worker.log, activeRuns: () => [], byRun: () => null };
    if (holdsLiveRun(ctx, worker)) return worker.stop({ release: true });
    if (await stopContainer(ctx.runDocker, worker.container, "the factory stops", ctx.log)) return worker.stop({ escalate: false });
    return worker.stop({ release: true });
  }

  notice() {
    return (this.ctx?.gate ?? this.worker.gate).suspect ? NOT_RESPONDING_NOTICE : "";
  }

  // tar into the container as root, then check the agent user cannot write.
  // Every docker call goes through runDocker, the stand-in tests replace.
  put(name, dir, mode = "replace") {
    return putContainer((args, input) => this.exec(args, input), this.worker.container, name, dir, mode);
  }

  remove(name) {
    return dropContainer((args) => this.exec(args), this.worker.container, name);
  }

  // Scratch clones live in the container's own volume: their diffs are made
  // there, as the agent user, with the same base and diff as the host's
  // (factory/budget.mjs scratchBase, scratchDiff) and a separate index.
  async partialWork(issueId) {
    if (!/^[A-Za-z0-9-]{1,40}$/.test(String(issueId)) || !this.worker.container) return [];
    const result = await this.exec(["exec", this.worker.container, "node", "-e", PARTIAL_WORK, String(issueId)]);
    if (!result.ok) throw new Error(`the scratch clones could not be read: ${result.stderr.trim().split("\n")[0]}`);
    return JSON.parse(result.stdout || "[]");
  }

  // The container was seeded with the clone at one commit (seed.mjs): a new
  // run never starts on an older one. When the clone moved (a landing, a
  // sync, an undo), or a sync fetched a commit of yours it lacks, new runs go
  // to a fresh container seeded at the new HEAD (containers.mjs cloneSeed);
  // a run in flight keeps the container, and the /repo, it started on.
  beforeRun() {
    return this.moveToHead();
  }

  async refresh() {
    try {
      return await this.moveToHead();
    } catch (error) {
      this.ctx?.log(`the agent container still has the clone's old commit: ${error.message}`);
      return false;
    }
  }

  // One move at a time. True when the agent worker was replaced.
  moveToHead() {
    const { ctx } = this;
    if (!ctx) return Promise.resolve(false);
    const task = async () => {
      const { agent } = ctx;
      // A container with no seeded commit mounts the clone (or was adopted
      // from before seeding): it already sees the clone as it moves.
      if (!agent.running || agent.remote || !agent.seeded || seedKey(ctx.config) === agent.seeded) return false;
      const running = ctx.activeRuns().filter((entry) => entry.role !== "host").map((entry) => entry.run_id);
      await ctx.refreshAgent(running);
      return true;
    };
    const next = (ctx.mirrorQueue ?? Promise.resolve()).then(task, task);
    ctx.mirrorQueue = next.catch(() => {});
    return next;
  }

  // The factory's runDocker when this connector was attached there; the
  // worker's own gate when the worker was made alone.
  exec(args, input) {
    return this.ctx ? this.ctx.runDocker(args, input) : this.docker(args, input);
  }
}

// A host over ssh: a container or a process there, reached through a tunnel.
// Its runs are read through the API; the factory does not delete them.
export class SshConnector extends Connector {
  constructor(worker, ctx) {
    super(worker, { keepsRuns: false, deletesRuns: false, sharesRunsDirectory: false, needsHostKey: true, overNetwork: true, freshOnChange: worker.config?.isolation === "docker" }, ctx);
  }

  info() {
    return this.worker.info();
  }

  docker(args) {
    return this.worker.docker(args);
  }

  // A container on the host: the same docker exec, over ssh. A process there:
  // a tar into the directory path() already returns, then made read-only.
  // overlay is the copy script's add-over mode; replace deletes first.
  put(name, dir, mode = "replace") {
    if (this.worker.config?.isolation === "docker") return putContainer(sshRunner(this.worker), this.worker.container, name, dir, mode);
    return putSshDir(this.worker, name, dir, mode);
  }

  remove(name) {
    if (this.worker.config?.isolation === "docker") return dropContainer(sshRunner(this.worker), this.worker.container, name);
    return dropSshDir(this.worker, name);
  }

  // A remote agent never starts on a mirror older than the clone.
  beforeRun() {
    return this.moveMirror();
  }

  async afterRetire() {
    if (this.worker.running) await this.serial(() => this.pruneMirrors());
  }

  // After a landing or a sync moved the clone: new runs go to a fresh agent
  // worker on a mirror of the new HEAD. A run in flight keeps the worker, and
  // the mirror, it started on. A worker that is down copies the clone when it
  // starts.
  async refresh() {
    try {
      return await this.moveMirror();
    } catch (error) {
      this.ctx.log(`the copy of the clone on ${this.worker.host} is out of date: ${error.message}`);
      return false;
    }
  }

  // One mirror change at a time. True when the agent worker was replaced.
  moveMirror() {
    return this.serial(async () => {
      const { ctx } = this;
      if (!ctx.agent.running) return false;
      const moved = await ctx.agent.behind();
      if (moved) await ctx.refreshAgent([...ctx.agent.invoked]);
      await this.pruneMirrors();
      return moved;
    });
  }

  serial(task) {
    const { ctx } = this;
    const next = (ctx.mirrorQueue ?? Promise.resolve()).then(task, task);
    ctx.mirrorQueue = next.catch(() => {});
    return next;
  }

  // Removes the mirror directories no worker serving a run has mounted: only
  // the newest and those of the current and retired workers stay.
  async pruneMirrors() {
    const { ctx } = this;
    const keep = [ctx.agent, ...ctx.retired].flatMap((worker) => [worker.mirrorDir, worker.mounted]).filter(Boolean).map((dir) => dir.split("/").pop());
    await ctx.agent.prune([...new Set(keep)]).catch((error) => ctx.log(`old copies of the clone on ${ctx.agent.host} were not removed: ${error.message}`));
  }

  // Retry now: the next attempt is due at once. An attempt already in flight
  // finishes, then the next one starts with no backoff.
  retryNow() {
    const { worker } = this;
    if (worker.running) return false;
    if (worker.starting) worker.immediate = true;
    else worker.triedAt = 0;
    return true;
  }

  // Accepts the host's key on offer when `fingerprint` is the one shown. The
  // backoff starts over: the next failure is a new problem.
  trust(fingerprint) {
    const accepted = this.ctx.keys.accept(fingerprint);
    this.worker.failures = 0;
    return accepted;
  }
}

// Puts the connector that matches `worker` on it and returns the worker.
export function attachConnector(worker, ctx = null) {
  const Kind = worker instanceof RemoteWorker ? SshConnector : worker.config?.isolation === "docker" ? DockerConnector : ProcessConnector;
  worker.connector = new Kind(worker, ctx);
  return worker;
}

// The host key store, only where an agent worker needs one.
export const agentKeys = (config) => (config.workerHost ? new HostKeys(config) : null);

// The host worker's role: "all" when the agent worker is that same process.
export const hostRole = (config) => (config.workerHost || config.isolation === "docker" ? "host" : "all");

// The agent worker of `workers` (a Workers), with its connector: over ssh, a
// container, or the host worker itself.
export function makeAgent(workers, log) {
  const { config, keys, gate, host } = workers;
  if (config.workerHost) return attachConnector(new RemoteWorker(config, log, keys), workers);
  return attachConnector(config.isolation === "docker" ? new Worker(config, "agent", log, gate) : host, workers);
}
