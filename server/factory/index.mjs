// The foreman. It owns the clock, the intake, and the gates between stages; it
// does none of the work. Each tick it settles runs that finished, starts the
// audits that are due, and moves every issue whose next step belongs to the
// factory. Steps that belong to a human wait until the human acts.
//
//   new issue ───────▶ queued ─triage─▶ plan_review ─approve─▶ ready
//                        ▲         │        │ (risk within the threshold skips plan review)
//      needs_info ◀──────┘         │        ▼
//                                  └─▶ split: the request became other issues
//   ready ─build─▶ built ─agent review─▶ reviewed ─merge─▶ review ─approve─▶ approved ─land─▶ done
//                                                    └─ risk within threshold, agent says merge, guardrails pass ─┘
//
// A waiting issue a human delegates to a child factory is built there, not
// here: it waits in `delegated` until the child's issue ends, then comes to
// review (done) or needs_info (rejected or failed).
//
// The product of a build is a git patch. Agent reviews run as soon as a
// patch is built, several at a time, on the commit it was built on. The
// merge step (replay on the newest commit and check; an agent only when the
// replay conflicts) and the landing run one issue at a time, so every patch
// is checked against a base that already contains the ones before it.
//
// A failed run parks the issue in `attention` with the stage it came from, so
// a human decides what happens next. The factory never retries on its own,
// with one exception: a run that died on a Claude usage limit goes back in
// line and waits for capacity.

import { cronMatches, nextRun, parseCron } from "../core/cron.mjs";
import { ActionError } from "../core/errors.mjs";
import { clip } from "../core/text.mjs";
import { WorkerBusy } from "../workers/index.mjs";
import { DEFAULT_WORKER_IMAGE, migratePolicy, resolveWorkerImage, validatePolicy } from "../workspace/index.mjs";
import { COMMAND_DEF, TOPICS } from "./topics.mjs";

export { SNAPSHOT_MS } from "./descendants.mjs";
export { COMMAND_DEF };
export { STAGES } from "./stages.mjs";

// The Factory object holds the state every topic works on, the settings,
// and the tick. Each topic lives in its own file as functions that take the
// factory as their first argument; they are attached as methods below.
export class Factory {
  constructor({ config, store, workers, runs, repo, log = () => {} }) {
    this.config = config;
    this.store = store;
    this.workers = workers;
    this.runs = runs;
    this.repo = repo;
    this.log = log;
    this.ticking = false;
    this.lastMinute = "";
    this.lastError = "";
    this.lastErrorDetails = "";
    this.errorRun = null;
    this.flowsChanged = false;
    // Each def's parameters, as the workers serve them (see loadDefs).
    this.defParams = {};
  }

  // Reads which parameters each def takes. Called at start and after the
  // workflows change.
  async loadDefs() {
    const defs = await this.workers.host.defs();
    this.defParams = Object.fromEntries(defs.map((def) => [def.name, def.params ?? []]));
    return defs;
  }

  get paused() {
    return this.store.state.paused;
  }

  // factory.json (see settings.mjs); ledger values from older factories
  // count until the first settings write folds them into the file.
  get policy() {
    return { ...this.config.policy, ...migratePolicy(this.store.state.policy) };
  }

  // The command that must pass before a patch can be reviewed or merged.
  get check() {
    return this.store.state.check ?? this.config.check;
  }

  get baseBranch() {
    return this.repo.branch;
  }

  setPaused(paused, by = "human") {
    this.store.state.paused = Boolean(paused);
    this.store.saveState();
    this.store.logDispatch({ at: new Date().toISOString(), kind: "control", note: paused ? "paused" : "resumed", by });
  }

  // The worker image the next start uses: the saved setting, else
  // FACTORY_WORKER_IMAGE, else the default. config.workerImage is this run's.
  nextWorkerImage() {
    return resolveWorkerImage(this.config.workerImageSetting, this.config.env);
  }

  // Checks that a restart can happen and records it. The process then exits
  // for its launcher (bin/factory or a supervisor) to start it again; runs
  // in flight are cut off and their stages go back in line on the next start.
  async prepareRestart(by = "human") {
    if (!this.config.supervised) {
      throw new ActionError("This factory was not started by bin/factory or a supervisor that restarts it. Restart it yourself.");
    }
    const image = this.nextWorkerImage();
    // The launcher builds the default image; any other must already be here.
    if (this.config.isolation === "docker" && image !== DEFAULT_WORKER_IMAGE && !(await this.workers.imageExists(image))) {
      throw new ActionError(`The worker image ${image} is not on this machine. Build or pull it, then restart.`);
    }
    this.store.logDispatch({ at: new Date().toISOString(), kind: "control", note: "restarting", by });
  }

  schedules() {
    return this.config.schedules.map((schedule) => {
      const saved = this.store.state.schedules[schedule.id] ?? {};
      const cron = saved.cron ?? schedule.cron;
      const enabled = saved.enabled ?? schedule.enabled;
      const next = enabled && !this.paused ? nextRun(cron) : null;
      return {
        ...schedule,
        cron,
        enabled,
        next_run_at: next ? next.toISOString() : null,
        last: saved.last ?? null,
        running: this.store.state.active.some((entry) => entry.schedule === schedule.id),
      };
    });
  }

  // Agent runs in the last 24 hours. Scripts-only runs are free.
  budget() {
    const used = this.store
      .dispatchesSince(Date.now() - 24 * 3600 * 1000)
      .filter((entry) => entry.kind === "run").length;
    const limit = this.policy.max_runs_per_day;
    return { used, limit, exhausted: used >= limit };
  }

  // An agent def that takes `readings` gets the last capacity readings, so
  // it picks its agent in agents.jh (see usage.mjs).
  async dispatch(def, args, link) {
    const role = this.workers.roleOf(def);
    if (this.defParams[def]?.includes("readings") && !("readings" in args)) args = { ...args, readings: this.readingsArg() };
    const key = `${def}:${link.issue ?? link.schedule ?? "manual"}:${Date.now()}`;
    const run = await this.workers.for(def).invoke(def, args, key);
    const entry = { run_id: run.run_id, def, role, started_at: new Date().toISOString(), ...link };
    this.store.addActive(entry);
    // Only agent work counts against the daily budget.
    const free = role === "host" || def === "selfcheck" || def === COMMAND_DEF;
    // (Host defs include the connectors: polling a tracker is not agent work;
    // a command schedule runs on the agent worker but calls no agent.)
    this.store.logDispatch({ at: entry.started_at, kind: free ? "system" : "run", def, run_id: run.run_id, ...link });
    this.log(`started ${def} run ${run.run_id}${link.issue ? ` for ${link.issue}` : ""}`);
    return run;
  }

  // The clone has one writer at a time: sync, merge, landing,
  // revert, and saves all take this lane.
  laneBusy() {
    return this.store.state.active.some((entry) => entry.lane);
  }

  parseResult(run) {
    try {
      return JSON.parse(run.result_text);
    } catch {
      throw new Error(`run returned no JSON result:\n${clip(run.result_text, 2000)}`);
    }
  }

  // Things a human must set up before the factory builds anything.
  setup() {
    const missing = [];
    if (!this.check) missing.push({ key: "check", text: "Set the check command: the command that must pass before a patch is reviewed or merged. The factory does not build without one." });
    return missing;
  }

  syncProblem() {
    const sync = this.store.state.sync;
    return sync && !sync.ok && sync.upstream === this.repo.upstreamHead() ? sync.error : "";
  }

  // One step in the lane that writes to the clone. Returns after starting
  // at most one run.
  async driveLane(issues, agentsAllowed) {
    if (this.laneBusy()) return;
    if (this.repo.needsSync()) {
      // A sync that failed is not repeated until your branch moves again.
      if (!this.syncProblem()) {
        await this.dispatch("sync", { upstream: this.config.workspace, branch: this.baseBranch }, { by: "factory", lane: true });
        return;
      }
      // A conflict waits for its resolution (conflicts.mjs); nothing else
      // merges or lands until it is in.
      const resolved = issues.find((issue) => issue.type === "sync" && issue.state === "approved");
      if (!resolved) return;
      if (resolved.patch.base_sha !== this.repo.head()) {
        this.store.transition(resolved, "ready", "factory", "the clone moved since the resolution; resolving again");
        return;
      }
      await this.startStage("land", resolved);
      return;
    }
    this.closeStaleConflict();
    const head = this.repo.head();
    const approved = issues.find((issue) => issue.state === "approved");
    if (approved) {
      if (approved.patch.base_sha !== head) {
        // The clone moved since this patch was merged against it. Replay
        // it; the approval survives only if the change is the same.
        this.store.transition(approved, "reviewed", "factory", "the base moved since review; replaying the patch");
        return;
      }
      await this.startStage("land", approved);
      return;
    }
    const reviewed = this.nextToMerge(issues);
    if (reviewed && agentsAllowed && !this.budget().exhausted) await this.startStage("merge", reviewed);
  }

  async applyFlowChanges() {
    if (!this.flowsChanged) return;
    if (!this.workers.docker) {
      // A local worker reloads its files on change; their parameters may
      // have changed with them.
      this.flowsChanged = false;
      await this.loadDefs().catch((error) => this.log(`reading the defs: ${error.message}`));
      return;
    }
    // Runs in flight finish on the old container; new work starts at once.
    const running = this.store.state.active.filter((entry) => entry.role !== "host").map((entry) => entry.run_id);
    this.log(running.length ? `workflows changed; starting a fresh agent worker while ${running.length} run(s) finish on the old one` : "workflows changed; restarting the agent worker");
    this.flowsChanged = false;
    // A container that cannot start is down; the status says why (workflows.mjs).
    await this.workers.refreshAgent(running).catch((error) => this.log(`the agent worker could not start: ${error.message}`));
    await this.loadDefs().catch((error) => this.log(`reading the defs: ${error.message}`));
  }

  async tick(now = new Date()) {
    if (this.ticking) return;
    this.ticking = true;
    try {
      this.ingestDropFolder();
      await this.reviveWorkers();
      // With a worker down no run can be read or started; idleReason says why.
      if (this.workers.down.length) {
        this.lastError = "";
        return;
      }
      for (const entry of [...this.store.state.active]) await this.settle(entry);
      await this.workers.retire(this.store.state.active);
      await this.applyFlowChanges();
      await this.watchWorkflows();
      await this.drivePull();
      if (this.paused) return;

      const minute = now.toISOString().slice(0, 16);
      const newMinute = minute !== this.lastMinute;
      this.lastMinute = minute;
      if (newMinute) {
        for (const connector of this.connectors()) {
          if (connector.enabled && !connector.running && connector.project && cronMatches(parseCron(connector.cron), now)) {
            await this.runConnector(connector, "cron");
          }
        }
      }
      const due = newMinute
        ? this.schedules().filter((schedule) => schedule.enabled && !schedule.running && cronMatches(parseCron(schedule.cron), now))
        : [];
      // A command calls no agent, so it waits for neither capacity nor budget.
      for (const schedule of due.filter((entry) => entry.command !== undefined)) {
        await this.runSchedule(schedule, "cron").catch((error) => {
          if (error instanceof WorkerBusy) throw error;
          this.log(`schedule ${schedule.id}: ${error.message}`);
        });
      }
      const flows = due.filter((schedule) => schedule.command === undefined);
      // Oldest first: the line is a queue, not a stack.
      const issues = this.store.listIssues().reverse();
      await this.reportOutcomes(issues);
      await this.pollDelegated(issues);
      const ready = this.setup().length === 0;
      const wantsAgent = flows.length > 0 || issues.some((issue) => ["queued", "ready", "built", "reviewed"].includes(issue.state));
      const agentsAllowed = wantsAgent && !this.flowsChanged ? await this.usageAllows(now.getTime()) : false;
      // Keep the reading fresh while agents work, even with nothing new to start.
      if (!wantsAgent && this.store.state.active.some((entry) => entry.role === "agent")) await this.refreshUsage(now.getTime());

      // Builds up to their floor first; then other agent work; then more
      // builds in whatever slots are left (stages.mjs).
      if (agentsAllowed) await this.startFloorBuilds(issues, ready);
      if (agentsAllowed) {
        for (const schedule of flows) {
          if (this.budget().exhausted) break;
          await this.runSchedule(schedule, "cron");
        }
      }
      if (ready) await this.driveLane(issues, agentsAllowed);
      if (agentsAllowed) await this.startWaiting(issues, ready);
      this.clearTickError();
    } catch (error) {
      if (!(error instanceof WorkerBusy)) {
        this.recordTickError(error.message);
        this.log(`tick: ${error.message}`);
      }
    } finally {
      this.ticking = false;
    }
  }
}

// Every exported function of a topic file becomes a method of the factory,
// called with the factory as its first argument. To find one, search for
// `export function <name>` under server/factory/.
for (const topic of TOPICS) {
  for (const [name, fn] of Object.entries(topic)) {
    if (typeof fn !== "function") continue;
    Factory.prototype[name] = function method(...args) {
      return fn(this, ...args);
    };
  }
}
