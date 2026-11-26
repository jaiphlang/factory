// The foreman. It owns the clock, the intake, and the gates between stages; it
// does none of the work. Each tick it settles runs that finished, starts the
// audits that are due, and moves every issue whose next step belongs to the
// factory. Steps that belong to a human wait until the human acts.
//
//   new issue ───────▶ queued ─triage─▶ plan_review ─approve─▶ ready
//                        ▲         │        │ (risk within the threshold skips plan review)
//      needs_info ◀──────┘         │        ▼
//                                  └─▶ split: the request became other issues
//   ready ─build─▶ reviewed ─check─▶ built ─agent review─▶ review ─approve─▶ approved ─land─▶ done
//                         └─ check fails ─▶ ready          └─ risk within threshold, agent says merge, guardrails pass ─┘
//   A submitted patch skips the build: triage (or plan approval) moves it to reviewed.
//
// A waiting issue a human delegates to a child factory is built there, not
// here: it waits in `delegated` until the child's issue ends, then comes to
// review (done) or needs_info (rejected or failed).
//
// The product of a build is a git patch. The check replays it on the newest
// commit and runs the full check before anyone reviews it; a failure goes
// back to the build. The agent review then reads that replay, several at a
// time. The check and the landing run one at a time, so every patch is
// checked against a base that already contains the ones before it. Several
// waiting patches may share one replay and check, and each is reviewed
// after (batch.mjs).
//
// A failed run parks the issue in `attention` with the stage it came from, so
// a human decides what happens next. The factory never retries on its own,
// with one exception: a run that died on a Claude usage limit goes back in
// line and waits for capacity.

import { cronMatches, nextRun, parseCron } from "../core/cron.mjs";
import { ActionError } from "../core/errors.mjs";
import { clip } from "../core/text.mjs";
import { WorkerBusy } from "../workers/index.mjs";
import { DEFAULT_WORKER_IMAGE, resolveWorkerImage, validatePolicy } from "../workspace/index.mjs";
import { ARCHIVE_EVERY_MS, BATCH_DEF, COMMAND_DEF, TOPICS } from "./topics.mjs";

export { SNAPSHOT_MS } from "./descendants.mjs";
export { ARCHIVE_EVERY_MS, COMMAND_DEF };
export { STAGES } from "./stages.mjs";

// The Factory object holds the state every topic works on, the settings,
// and the tick. Each topic lives in its own file as functions that take the
// factory as their first argument; they are attached as methods below.
export class Factory {
  constructor({ config, store, workers, runs, repo, slots = null, log = () => {}, clock }) {
    this.config = config;
    // Wall time and a monotonic reading, in milliseconds; the watchdog
    // compares the two between ticks to notice the machine sleeping.
    this.clock = clock ?? { wall: () => Date.now(), mono: () => performance.now() };
    this.store = store;
    this.workers = workers;
    this.runs = runs;
    this.repo = repo;
    // The check slots in scratch (CheckSlots), or null: the limit on full
    // checks at once, and which runs wait for one (liveness.mjs).
    this.slots = slots;
    this.log = log;
    this.ticking = false;
    this.lastMinute = "";
    this.lastError = "";
    this.lastErrorDetails = "";
    this.errorRun = null;
    // Set when the workflows change; cleared once the agent worker serves
    // them (applyFlowChanges in workflows.mjs). refresh: a failed try.
    this.flowsChanged = false;
    this.refresh = null;
    // Each def's parameters, as the workers serve them (see loadDefs).
    this.defParams = {};
    // Each def's description, the comment above it in factory.jh (ship.mjs).
    this.defDescriptions = {};
    // Defs this code called that the workflows lack (needsDef in stages.mjs).
    this.missingDefs = new Set();
    // The commit of the code this process runs (drift.mjs).
    this.code = null;
    // The stage the next free agent slot looks at first (slots.mjs). In
    // memory only: after a restart it starts again at triage.
    this.rotation = 0;
    // Due schedules that call an agent, waiting for a slot (slots.mjs).
    this.dueSchedules = new Map();
  }

  // Reads which parameters each def takes. Called at start and after the
  // workflows change.
  async loadDefs() {
    const defs = await this.workers.host.defs();
    this.defParams = Object.fromEntries(defs.map((def) => [def.name, def.params ?? []]));
    this.defDescriptions = Object.fromEntries(defs.map((def) => [def.name, String(def.description ?? "")]));
    for (const def of this.missingDefs) if (def in this.defParams) this.missingDefs.delete(def);
    return defs;
  }

  get paused() {
    return this.store.state.paused;
  }

  // factory.json, tightened by the parent's policy when this factory is a
  // child (parent-policy.mjs). Ledger values from older factories count
  // until the first settings write folds them into the file.
  get policy() {
    return this.policyGate().policy;
  }

  // True when a parent is configured but no policy has been read from it yet.
  get policyHeld() {
    return this.policyGate().held;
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
        // A Ship schedule's run waits in the ship queue first (ship.mjs).
        running: this.store.state.active.some((entry) => entry.schedule === schedule.id)
          || Boolean(this.store.state.pull?.pending && this.store.state.pull.schedule === schedule.id),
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
  // it picks its agent in agents.jh (see usage.mjs). `on`: the worker to
  // run it on, instead of the one new runs of `def` go to (the doctor runs
  // on the container of the run it treats).
  async dispatch(def, args, link, on = null) {
    const role = this.workers.roleOf(def);
    if (on ? !on.running : !this.workers.up(role)) throw new ActionError(`The ${(on ?? this.workers.for(def)).label} cannot run ${def} now: it is down, or serves the shipped workflows for the host defs only.`);
    // The tick checks with needsDef first; this catches the rest, in one sentence.
    if (!this.needsDef(def)) throw new ActionError(this.missingDefNote(def));
    if (this.defParams[def]?.includes("readings") && !("readings" in args)) args = { ...args, readings: this.readingsArg() };
    const key = `${def}:${link.issue ?? link.schedule ?? "manual"}:${Date.now()}`;
    const run = await (on ? on.invoke(def, args, key) : this.workers.invoke(def, args, key));
    if (on) this.workers.track(on, run.run_id);
    const entry = { run_id: run.run_id, def, role, started_at: new Date().toISOString(), ...link };
    this.store.addActive(entry);
    // Only agent work counts against the daily budget.
    const free = role === "host" || def === "selfcheck" || def === COMMAND_DEF || def === BATCH_DEF;
    // (Host defs include the imports: polling a tracker is not agent work;
    // a command schedule and a batch check run on the agent worker but call
    // no agent.)
    // A run's label ("check-only") is its note, so the issue's runs keep it.
    this.store.logDispatch({ at: entry.started_at, kind: free ? "system" : "run", def, run_id: run.run_id, ...link, note: link.label });
    this.log(`started ${def} run ${run.run_id}${link.issue ? ` for ${link.issue}` : ""}`);
    return run;
  }

  // The clone has one writer at a time: sync, the check, landing,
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
  // at most one run. The check needs an agent slot, so it is not started
  // here: when the lane is free for one, this returns the reviewed issue it
  // would take, for the slots to pick (slots.mjs), alone or in a batch.
  async driveLane(issues) {
    if (this.laneBusy()) return;
    if (this.repo.needsSync()) {
      // A sync that failed is not repeated until your branch moves again.
      if (!this.syncProblem()) {
        if (!this.needsDef("sync")) return;
        await this.dispatch("sync", { upstream: this.config.workspace, branch: this.baseBranch }, { by: "factory", lane: true });
        return;
      }
      // laneHeld (conflicts.mjs) is this stop: nothing else merges or lands
      // until the resolution is approved.
      if (this.laneHeld(issues)) return;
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
    // An approved patch on the head lands; batch members land in order
    // (nextToLand in batch.mjs).
    const next = this.nextToLand(issues);
    if (next?.stale) {
      // The clone moved since this patch was merged against it. Replay
      // it; the approval survives only if the change is the same.
      this.store.transition(next.stale, "reviewed", "factory", "the base moved since review; replaying the patch");
      return;
    }
    if (next) {
      await this.startStage("land", next.land);
      return;
    }
    return this.nextToCheck(issues);
  }

  async tick(now = new Date(this.clock.wall())) {
    if (this.ticking) return;
    this.ticking = true;
    try {
      // A child refreshes its parent's policy in the background. A miss
      // keeps the last policy; it does not delay this tick.
      void this.refreshParentPolicy();
      this.ingestDropFolder();
      this.slots?.setLimit(this.policy.max_parallel_checks);
      await this.reviveWorkers();
      // A worker that is down holds only what it serves: its runs wait to
      // settle and its defs to start; idleReason says why. One that is up
      // but does not answer leaves that run active (settle.mjs) and this
      // loop goes on to the next run.
      const host = this.workers.up("host");
      for (const entry of [...this.store.state.active]) if (this.workers.byRun(entry).running) await this.settle(entry);
      await this.workers.retire(this.store.state.active);
      await this.applyFlowChanges(now.getTime());
      await this.watchWorkflows();
      // Only a human or a Ship schedule queues it: nothing ships after a landing.
      if (host) await this.driveShip();
      if (this.paused) return;

      const minute = now.toISOString().slice(0, 16);
      const newMinute = minute !== this.lastMinute;
      this.lastMinute = minute;
      const agent = this.workers.up("agent");
      // An import schedule runs on the host worker, the others on the agent worker.
      const roleOf = (schedule) => this.workers.roleOf(schedule.command === undefined ? schedule.def : COMMAND_DEF);
      const due = newMinute
        ? this.schedules().filter((schedule) => schedule.enabled && !schedule.running && this.workers.up(roleOf(schedule)) && cronMatches(parseCron(schedule.cron), now)
          && this.needsDef(schedule.command === undefined ? schedule.def : COMMAND_DEF))
        : [];
      // A command or an import calls no agent, so it waits for neither capacity nor budget.
      const free = (schedule) => schedule.command !== undefined || roleOf(schedule) === "host";
      for (const schedule of due.filter(free)) {
        await this.runSchedule(schedule, "cron").catch((error) => {
          if (error instanceof WorkerBusy) throw error;
          this.log(`schedule ${schedule.id}: ${error.message}`);
        });
      }
      this.queueSchedules(due.filter((schedule) => !free(schedule)));
      // Oldest first: the line is a queue, not a stack.
      const issues = this.store.listIssues().reverse();
      for (const issue of issues) this.adoptLegacyReview(issue);
      if (host) await this.reportOutcomes(issues);
      await this.pollDelegated(issues);
      // A part for a child is filed only once the part it waits for has landed there.
      await this.advanceChains(issues);
      const ready = this.setup().length === 0;
      const wantsAgent = agent && (this.dueSchedules.size > 0 || issues.some((issue) => ["queued", "ready", "built", "reviewed"].includes(issue.state)));
      // The capacity check runs on the host worker; without it only an open gate lets work start.
      const gate = () => (host ? this.usageAllows(now.getTime()) : ["off", "open"].includes(this.usage(now.getTime()).state));
      const agentsAllowed = wantsAgent && !this.flowsChanged ? await gate() : false;
      // Keep the reading fresh while agents work, even with nothing new to start.
      if (host && !wantsAgent && this.store.state.active.some((entry) => entry.role === "agent")) await this.refreshUsage(now.getTime());

      // The lane first (sync, landing); then every free agent slot, by
      // priority, then stage in turn, then age (slots.mjs).
      const toCheck = ready && host ? await this.driveLane(issues) : null;
      if (agentsAllowed) await this.fillSlots(issues, { ready, toCheck });
      this.clearTickError();
    } catch (error) {
      if (!(error instanceof WorkerBusy)) {
        this.recordTickError(error.message);
        this.log(`tick: ${error.message}`);
      }
    } finally {
      // Also paused or after a failed tick: the watchdog is what notices a
      // factory that keeps failing (watchdog.mjs).
      // Then the doctor, for the hung runs it found (doctor.mjs).
      this.noteWaitReasons(this.store.listIssues());
      this.noteConflictApproval();
      await this.watch(now.getTime(), this.clock.mono())
        .then(() => this.consultDoctor(now.getTime()))
        .catch((error) => this.log(`watchdog: ${error.message}`));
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
