// Clients for the work plane: `jaiph serve` processes exposing the defs in
// factory.jh of the workflows directory (config.flowsRel) of the clone.
//
// Isolation "host": one local process runs every def.
// Isolation "docker": two workers.
//   - the agent worker is a container. It holds the agent key, sees the clone
//     read-only, and can write only to a scratch directory and the runs
//     directory. Agents run here.
//   - the host worker is a local process with no agent credentials. It runs
//     the scripts-only defs that write to the clone (validate_landed,
//     save_files) or your checkout (ship). Integrate, sync and undo run with
//     the agents (recover may call one) and publish their commits as a
//     bundle; the control plane moves the clone to them.
//
// worker.mjs is one process; commands.mjs builds its command line. A worker
// that cannot load the clone's workflows serves the last good ones
// (fallback.mjs), and one that cannot start at all does not stop the factory.
//
// With "worker_host" in factory.json (experimental), the agent worker runs on
// that host over ssh (remote.mjs), as a container or a process to match the
// isolation, and the host worker stays here. Without it nothing here uses ssh.

import { shipGrantMap } from "../core/ship-env.mjs";
import { AGENT_SECRETS } from "./commands.mjs";
import { adoptOrphans, letGo, stopRetired } from "./drain.mjs";
import { cloneFlows, flowsTree, stampProblems } from "./fallback.mjs";
import { holdWorker } from "./held.mjs";
import { HostKeys } from "./host-key.mjs";
import { RemoteWorker } from "./remote.mjs";
import { DockerGate, Worker, WorkerBusy, imageExists } from "./worker.mjs";

export { RemoteWorker, Worker, WorkerBusy, imageExists };

// Defs the factory runs on the host worker: they write to the clone or
// your checkout. They never run where agents run. A schedule can run any
// other def there too, with "worker": "host" (a tracker import holds its
// token there).
// capacity runs here too: a `claude setup-token` token can run agents but
// cannot see the plan's usage, so the reading uses the stored `claude` and
// `cursor-agent` logins on this machine.
export const HOST_DEFS = ["validate_landed", "ship", "save_files", "capacity"];
// How often a worker that could not start is tried again.
export const REVIVE_MS = 60000;

// Routes each def to the worker allowed to run it.
export class Workers {
  constructor(config, log = () => {}, gate = null) {
    this.config = config;
    this.log = log;
    this.docker = config.isolation === "docker";
    // A remote agent worker splits the work like Docker does: agents there,
    // the defs that write the clone here.
    this.remote = Boolean(config.workerHost);
    this.split = this.docker || this.remote;
    this.keys = this.remote ? new HostKeys(config) : null;
    // Every local docker call goes through this gate (docker-gate.mjs).
    this.gate = gate ?? new DockerGate({ log });
    // The in-flight runs (run_id, role), set by the owner of the ledger.
    this.activeRuns = () => [];
    this.host = new Worker(config, this.split ? "host" : "all", log, this.gate);
    this.agent = this.split ? this.newAgent(log) : this.host;
    // Agent containers replaced while they had runs in flight. Each keeps
    // only the runs it is serving (worker.runs) until they settle, then stops.
    this.retired = [];
    // Last overflow line, so a count still over the cap is not logged again.
    this.overCap = "";
    // The ship run, when ship_env has a value: a local serve that alone
    // holds those credentials. Null until the first such ship.
    this.ship = null;
    this.shipRuns = new Set();
    // One local serve per host schedule that lists env, by schedule id, and
    // the run each one is serving.
    this.scheduled = new Map();
    this.scheduledRuns = new Map();
    // One docker command: a stand-in in tests; on the host for a remote worker.
    this.runDocker = this.remote ? (args) => this.agent.docker(args) : (args) => this.gate.call(args);
  }

  newAgent(log = this.agent.log) {
    return this.remote ? new RemoteWorker(this.config, log, this.keys) : new Worker(this.config, "agent", log, this.gate);
  }

  for(def) {
    return HOST_DEFS.includes(def) ? this.host : this.agent;
  }

  // Starts `def`. A ship_env value is granted only on the ship worker, which
  // is started on the first ship that needs it. Every other def uses the
  // ordinary worker, which does not have the values.
  async invoke(def, args, key) {
    // A remote agent never starts on a mirror older than the clone.
    if (this.remote && this.for(def) === this.agent) await this.moveMirror();
    const worker = await this.prepare(def);
    const run = await worker.invoke(def, args, key);
    worker.invoked?.add(run.run_id);
    if (worker === this.ship) this.shipRuns.add(run.run_id);
    return run;
  }

  async prepare(def) {
    if (def !== "ship") return this.for(def);
    const grants = shipGrantMap(this.config.shipEnv, this.config.env);
    if (!Object.values(grants).some(Boolean)) return this.for(def);
    const { worker, replaced } = await holdWorker(this.config, this.log, this.ship, grants);
    if (replaced) this.shipRuns.clear();
    this.ship = worker;
    return this.ship;
  }

  // The serve for a host schedule that lists env: a local worker that alone
  // holds those values, started on the first run and replaced when the names
  // or values change. One for a schedule that dropped its env is stopped
  // once its runs end.
  async forSchedule(schedule) {
    for (const [id, worker] of [...this.scheduled]) {
      const current = this.config.schedules.find((entry) => entry.id === id);
      if (current?.env?.length || [...this.scheduledRuns.values()].includes(worker)) continue;
      await worker.stop();
      this.scheduled.delete(id);
    }
    const { worker, replaced } = await holdWorker(this.config, this.log, this.scheduled.get(schedule.id), shipGrantMap(schedule.env, this.config.env));
    if (replaced) for (const [runId, owner] of this.scheduledRuns) if (owner === replaced) this.scheduledRuns.delete(runId);
    this.scheduled.set(schedule.id, worker);
    return worker;
  }

  // The names of the agent credentials the agent workers get.
  agentCredentials() {
    return AGENT_SECRETS.filter((key) => this.config.env[key]);
  }

  // The worker serving an active run: an agent run started before the
  // workflows changed stays on the container that started it.
  byRun(entry) {
    if (entry?.run_id && this.shipRuns.has(entry.run_id)) return this.ship;
    if (this.scheduledRuns.has(entry?.run_id)) return this.scheduledRuns.get(entry.run_id);
    if (entry?.role === "host") return this.host;
    return this.retired.find((worker) => worker.runs.has(entry?.run_id)) ?? this.agent;
  }

  // A fresh agent container for changed workflows. Runs this container is
  // serving finish on it; retire() stops it once they settle. `running` is
  // every in-flight agent run, but only the ones this container serves are
  // recorded, so a later refresh does not pin an idle one to a build that
  // lives on an older container. When the fresh one cannot start at all,
  // the old one keeps serving what it has and this throws, so the caller
  // tries again later. `quiet`: the caller reports that failure itself, and
  // the old one is not marked as unable to load the workflows (the doctor's
  // restart_worker, in doctor.mjs).
  async refreshAgent(running, { quiet = false } = {}) {
    const fresh = this.newAgent();
    const old = this.agent;
    try {
      await fresh.start();
    } catch (error) {
      if (!old.running) throw error;
      if (quiet) throw new Error(fresh.error || error.message);
      const failed = { error: fresh.error, tree: flowsTree(this.config) };
      if (old.fallback) old.fallback = { ...old.fallback, ...failed, failed: cloneFlows(this.config).commit };
      else old.reloadFailed = failed;
      this.log(`${fresh.error}; the running agent worker keeps the workflows it has`);
      throw new Error(fresh.error || error.message);
    }
    const served = running.filter((id) => this.byRun({ run_id: id }) === old);
    this.agent = fresh;
    old.runs = new Set(served);
    this.retired.push(old);
    if (running.length === 0) await stopRetired(this, old, "replaced with no runs in flight");
  }

  // A run started on `worker` itself (the doctor, on the container of the
  // run it treats): a retired container serves it too, and stops only once
  // it settles.
  track(worker, runId) {
    if ([...this.scheduled.values()].includes(worker)) this.scheduledRuns.set(runId, worker);
    if (this.retired.includes(worker)) worker.runs.add(runId);
  }

  // On each tick: a retired container keeps a run id only when that run is
  // still in `active` and this container is the one serving it (the oldest
  // retired that has the id, the same choice byRun makes). Copied ids and
  // finished, cancelled, interrupted or cleared runs are dropped. With no
  // run left it stops. Then if the current plus retired exceed the slots
  // in effect plus one (`maxConcurrent`), extras that still have a live
  // run stay and that is logged. One that Docker fails to stop stays
  // retired and is tried again on the next call.
  async retire(active) {
    const ids = new Set(active.map((entry) => entry.run_id));
    for (const runId of this.scheduledRuns.keys()) if (!ids.has(runId)) this.scheduledRuns.delete(runId);
    const before = this.retired.length;
    for (const worker of [...this.retired]) {
      worker.runs = new Set([...worker.runs].filter((id) => ids.has(id) && this.byRun({ run_id: id }) === worker));
      if (worker.runs.size) continue;
      await stopRetired(this, worker, "its last run settled");
    }
    if (this.remote && this.retired.length < before && this.agent.running) await this.serialMirror(() => this.pruneMirrors());
    this.capRetired();
  }

  // When the current agent plus retired ones exceed maxConcurrent + 1,
  // idle retired containers (no live run) are already stopped above. A
  // retired one that still serves a live run stays; if the count is still
  // over the cap, one log line says so (not again while it stays over)
  // and the extras stay.
  capRetired() {
    if (!this.split) return;
    const cap = this.config.maxConcurrent + 1;
    const n = this.retired.length + 1;
    const note = n > cap ? `${n} agent containers running, over the cap of ${cap}` : "";
    if (note && note !== this.overCap) this.log(note);
    this.overCap = note;
  }

  // The workers new runs go to; retired ones only finish theirs.
  current() {
    return this.split ? [this.host, this.agent] : [this.host];
  }

  roleOf(def) {
    return HOST_DEFS.includes(def) ? "host" : "agent";
  }

  // Whether new runs of `role` ("host" or "agent") can start. A worker on
  // the shipped workflows serves the host defs only.
  up(role) {
    const worker = role === "host" ? this.host : this.agent;
    return worker.running && !(role === "agent" && worker.fallback?.shipped);
  }

  // The tree of the clone's workflows, to tell whether they changed.
  flowsTree() {
    return flowsTree(this.config);
  }

  // The workers new runs go to.
  get serving() {
    return this.split ? [this.host, this.agent] : [this.host];
  }

  async startAgent() {
    // A remote worker checks the image on its host.
    if (this.remote) return this.agent.start();
    const image = this.config.workerImage;
    if (!(await imageExists(image, this.gate))) {
      this.agent.triedAt = Date.now();
      this.agent.error = `The worker image ${image} is not on this machine: build or pull it, or clear the worker image in Settings (factory.json "worker_image") or FACTORY_WORKER_IMAGE.`;
      throw new Error(this.agent.error);
    }
    await this.agent.start();
  }

  // A worker that cannot start stops neither the other one nor the factory:
  // its error stays for the status, and revive() tries again. Containers an
  // earlier process left up are stopped or adopted first.
  async start() {
    if (this.docker && !this.remote) await adoptOrphans(this);
    await this.host.start().catch((error) => this.log(`${this.host.label} could not start: ${error.message}`));
    if (this.split) await this.startAgent().catch((error) => this.log(`${this.agent.label} could not start: ${error.message}`));
  }

  // Starts again, at most every REVIVE_MS, a worker that could not start;
  // a remote one after its own backoff, logging only a new reason.
  // True when one came up.
  async revive(now = Date.now()) {
    let revived = false;
    for (const worker of this.serving) {
      if (worker.running || worker.restarting || !worker.error || now - worker.triedAt < (worker.retryMs ?? REVIVE_MS)) continue;
      await (worker === this.agent && this.split ? this.startAgent() : worker.start())
        .then(() => { revived = true; })
        .catch((error) => { if (!(worker instanceof RemoteWorker)) this.log(`${worker.label} still cannot start: ${error.message}`); });
    }
    return revived;
  }

  // Retry now: the remote agent worker's next attempt is due at once. An
  // attempt already in flight finishes, then the next one starts with no
  // backoff. False when there is no remote worker or it is already up.
  retryNow() {
    if (!this.remote || this.agent.running) return false;
    if (this.agent.starting) this.agent.immediate = true;
    else this.agent.triedAt = 0;
    return true;
  }

  // After a landing or a sync moved the clone: new runs go to a fresh agent
  // worker on a mirror of the new HEAD. A run in flight keeps the worker, and
  // the mirror, it started on. A worker that is down copies the clone when it
  // starts.
  async refreshMirror() {
    if (!this.remote) return false;
    try {
      return await this.moveMirror();
    } catch (error) {
      this.log(`the copy of the clone on ${this.agent.host} is out of date: ${error.message}`);
      return false;
    }
  }

  // One mirror change at a time. True when the agent worker was replaced.
  moveMirror() {
    return this.serialMirror(async () => {
      if (!this.agent.running) return false;
      const moved = await this.agent.behind();
      if (moved) await this.refreshAgent([...this.agent.invoked]);
      await this.pruneMirrors();
      return moved;
    });
  }

  serialMirror(task) {
    const next = (this.mirrorQueue ?? Promise.resolve()).then(task, task);
    this.mirrorQueue = next.catch(() => {});
    return next;
  }

  // Removes the mirror directories no worker serving a run has mounted: only
  // the newest and those of the current and retired workers stay.
  async pruneMirrors() {
    const keep = [this.agent, ...this.retired].flatMap((worker) => [worker.mirrorDir, worker.mounted]).filter(Boolean).map((dir) => dir.split("/").pop());
    await this.agent.prune([...new Set(keep)]).catch((error) => this.log(`old copies of the clone on ${this.agent.host} were not removed: ${error.message}`));
  }

  // Accepts the remote host's key on offer when `fingerprint` is the one
  // shown. The backoff starts over: the next failure is a new problem.
  trustHost(fingerprint) {
    if (!this.remote) throw new Error("This factory has no remote worker host.");
    const accepted = this.keys.accept(fingerprint);
    this.agent.failures = 0;
    return accepted;
  }

  // What Settings shows about the remote worker, or null without one.
  remoteInfo() {
    return this.remote ? this.agent.info() : null;
  }

  // Goes back to the clone's workflows once they changed since they failed
  // to load: a fresh agent container, or a local worker restarted when no
  // run of its own is in flight. True when a worker started again.
  async recover(active) {
    const tree = flowsTree(this.config);
    let restarted = false;
    for (const worker of this.serving) {
      if (!worker.fallback || worker.fallback.tree === tree || !worker.running) continue;
      const mine = worker.role === "all" ? active : active.filter((entry) => (entry.role === "host") === (worker.role === "host"));
      if (worker.role !== "agent" && mine.length) continue;
      const again = worker.role === "agent" ? this.refreshAgent(mine.map((entry) => entry.run_id)) : worker.restart();
      await again.then(() => { restarted = true; }).catch((error) => this.log(`${worker.label}: ${error.message}`));
    }
    return restarted;
  }

  // Why a worker does not serve the clone's workflows (last good ones, shipped
  // ones, old defs, or down), each with `since`.
  problems() { return stampProblems(this.problemList(), (this.problemsSeen ??= new Map())); }
  problemList() {
    return this.serving.flatMap((worker) => {
      const about = { role: worker.role, label: worker.label };
      if (worker.fallback) return [{ ...about, kind: worker.fallback.shipped ? "shipped" : "fallback", ...worker.fallback }];
      if (worker.reloadFailed) return [{ ...about, kind: "reload", ...worker.reloadFailed }];
      if (!worker.running && !worker.restarting && worker.error) {
        // A remote worker also says when it tries again and what is wrong.
        const retry = worker.retryMs ? { retry_at: new Date(worker.triedAt + worker.retryMs).toISOString(), reason: worker.reason } : {};
        return [{ ...about, kind: "down", error: worker.error, ...retry }];
      }
      return [];
    });
  }

  // Each worker that is down, in one sentence.
  get down() {
    return this.problems().filter((problem) => problem.kind === "down").map((problem) => problem.error);
  }

  // Whether Docker is suspect, and since when (docker-gate.mjs).
  get dockerState() {
    return this.gate.state();
  }

  imageExists(image) {
    return imageExists(image, this.gate);
  }

  // A container with a live run keeps running (drain.mjs letGo).
  async stop() {
    const ship = [...(this.ship ? [this.ship] : []), ...this.scheduled.values()].map((worker) => worker.stop());
    const agents = this.split ? [this.agent, ...this.retired].map((worker) => letGo(this, worker)) : [];
    await Promise.all([this.host.stop(), ...agents, ...ship]);
    this.gate.close();
  }

  get restarting() { return this.host.restarting || (this.split && this.agent.restarting); }
  get restarts() { return this.host.restarts + (this.split ? this.agent.restarts : 0); }

  get lines() {
    const ship = [...(this.ship ? [this.ship] : []), ...this.scheduled.values()].flatMap((worker) => worker.lines.slice(-20));
    return this.split ? [...this.host.lines.slice(-20), ...this.agent.lines.slice(-20), ...ship] : [...this.host.lines, ...ship];
  }
}
