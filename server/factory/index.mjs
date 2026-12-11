// The foreman. It owns the clock, the intake, and the gates between stages; it
// does none of the work. Each tick it settles runs that finished, starts the
// audits that are due, and moves every issue whose next step belongs to the
// factory. Steps that belong to a human wait until the human acts.
//
//   new issue ───────▶ queued ─triage─▶ plan_review ─approve─▶ ready
//                        ▲         │        │ (safety at or above the minimum skips plan review)
//      needs_info ◀──────┘         │        ▼
//                                  └─▶ split: the request became other issues
//   ready ─build─▶ built ─agent review─▶ review ─approve─▶ approved ─integrate─▶ done
//                                    └─ safety meets the minimum, agent says merge, guardrails pass ─┘
//                     integrate fails ─▶ ready; its conflict resolution changed the patch ─▶ built
//   A submitted patch skips the build: triage (or plan approval) moves it to built.
//
// A waiting issue a human delegates to a child factory is built there, not
// here: it waits in `delegated` until the child's issue ends, then comes to
// review (done) or needs_info (rejected or failed).
//
// The product of a build is a git patch. The agent review reads it right
// after the build, several at a time. Approved patches wait for Integrate,
// the merge queue: one run at a time replays a batch of them onto the
// newest commit, runs the full tests once, and lands the ones that pass
// (integrate.mjs); a failing one goes back to the build.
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
import { ARCHIVE_EVERY_MS, TOPICS, hungText, startTickGuard } from "./topics.mjs";

export { SNAPSHOT_MS } from "./descendants.mjs";
export { ARCHIVE_EVERY_MS, hungText, startTickGuard };
export { STAGES } from "./stages.mjs";

// The Factory object holds the state every topic works on, the settings,
// and the tick. Each topic lives in its own file as functions that take the
// factory as their first argument; they are attached as methods below.
export class Factory {
  constructor({ config, store, workers, runs, repo, log = () => {}, clock }) {
    this.config = config;
    // Wall time and a monotonic reading, in milliseconds; the watchdog
    // compares the two between ticks to notice the machine sleeping.
    this.clock = clock ?? { wall: () => Date.now(), mono: () => performance.now() };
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
    // An update in progress holds new work back (the scheduler reads it).
    this.updateHeld = false;
    // The wait cycle the guard saw, as a sentence for the Floor (waiting.mjs).
    this.waitCycle = "";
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

  async setPaused(paused, by = "human") {
    this.store.state.paused = Boolean(paused);
    await this.store.saveState();
    await this.store.logDispatch({ at: new Date().toISOString(), kind: "control", note: paused ? "paused" : "resumed", by });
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
    this.writeShutdownMarker();
    await this.store.logDispatch({ at: new Date().toISOString(), kind: "control", note: "restarting", by });
  }

  schedules() {
    return this.config.schedules.map((schedule) => {
      const saved = this.store.state.schedules[schedule.id] ?? {};
      const cron = saved.cron ?? schedule.cron;
      const enabled = saved.enabled ?? schedule.enabled;
      const next = enabled && !this.paused ? nextRun(cron, undefined, schedule.timezone) : null;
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
  // on the container of the run it treats; a schedule with "worker":
  // "host" on the host worker), and `as` its role when that is not the
  // def's own.
  async dispatch(def, args, link, on = null, as = null) {
    const role = as ?? this.workers.roleOf(def);
    if (on ? !on.running : !this.workers.up(role)) throw new ActionError(`The ${(on ?? this.workers.for(def)).label} cannot run ${def} now: it is down, or serves the shipped workflows for the host defs only.`);
    // The tick checks with needsDef first; this catches the rest, in one sentence.
    if (!this.needsDef(def)) throw new ActionError(this.missingDefNote(def));
    if (this.defParams[def]?.includes("readings") && !("readings" in args)) args = { ...args, readings: this.readingsArg() };
    const key = `${def}:${link.issue ?? link.schedule ?? "manual"}:${Date.now()}`;
    const run = await (on ? this.workers.invokeOn(on, def, args, key) : this.workers.invoke(def, args, key));
    if (on) this.workers.track(on, run.run_id);
    const entry = { run_id: run.run_id, def, role, started_at: new Date().toISOString(), ...link };
    await this.store.addActive(entry);
    // Only agent work counts against the daily budget.
    const free = role === "host" || def === "selfcheck" || Boolean(link.schedule && !this.callsAgent(def));
    // (A scheduled def that takes no readings calls no agent, wherever it runs.)
    // A run's label ("check-only") is its note, so the issue's runs keep it.
    await this.store.logDispatch({ at: entry.started_at, kind: free ? "system" : "run", def, run_id: run.run_id, ...link, note: link.label });
    this.log(`started ${def} run ${run.run_id}${link.issue ? ` for ${link.issue}` : ""}`);
    return run;
  }

  // The clone has one writer at a time: sync, Integrate, validating a
  // landing, undo, and saves all take this lane.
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
  // at most one run. Integrate may call an agent, so it is not started
  // here: when the lane is free for it, this returns the batch it would
  // take (nextBatch in integrate.mjs), for the slots to pick (slots.mjs).
  async driveLane(issues) {
    if (this.laneBusy()) return null;
    if (this.repo.needsSync()) {
      // A sync that stopped is not repeated until you retry it or your
      // branch moves; until then nothing integrates (schedule/lane.mjs).
      if (this.syncProblem()) return null;
      if (!this.needsDef("sync")) return null;
      await this.startSync({ by: "factory" });
      return null;
    }
    return this.nextBatch(issues);
  }

  async tick(now = new Date(this.clock.wall())) {
    if (this.ticking) return;
    this.ticking = true;
    // Which tick this is and what it is doing: the hung-tick guard
    // (tick-guard.mjs) names the step when a tick never ends.
    this.tickCount = (this.tickCount ?? 0) + 1;
    const step = (name) => {
      this.tickStep = name;
    };
    try {
      step("reading the drop folder");
      // A child refreshes its parent's policy in the background. A miss
      // keeps the last policy; it does not delay this tick.
      void this.refreshParentPolicy();
      await this.ingestDropFolder();
      step("reviving workers");
      await this.reviveWorkers();
      // A worker that is down holds only what it serves: its runs wait to
      // settle and its defs to start; idleReason says why. One that is up
      // but does not answer leaves that run active (settle.mjs) and this
      // loop goes on to the next run.
      const host = this.workers.up("host");
      let unsettled = false;
      for (const entry of [...this.store.state.active]) {
        const worker = this.workers.byRun(entry);
        step(`settling ${entry.def} run ${String(entry.run_id).slice(0, 8)}${entry.issue ? ` of ${entry.issue}` : ""}`);
        if (worker.running) await this.settle(entry);
        else {
          unsettled = true;
          if (worker.connector?.facts.overNetwork) await this.remoteUnreached(entry);
        }
      }
      // The runs a restart cut off are settled by now: the marker has done its job.
      // A run whose worker is still starting keeps it until a later tick.
      if (!this.startupSettled && !unsettled && !this.shuttingDown) {
        this.startupSettled = true;
        this.clearShutdownMarker();
      }
      step("retiring workers");
      await this.workers.retire(this.store.state.active);
      step("loading workflow changes");
      await this.applyFlowChanges(now.getTime());
      await this.watchWorkflows();
      // Only a human or a Ship schedule queues it: nothing ships after a landing.
      step("shipping");
      if (host) await this.driveShip();
      step("checking for an update");
      // An update waiting for no run in flight holds new work back, even when paused.
      this.updateHeld = Boolean((await this.driveUpdate(now.getTime())) || (await this.driveAutoUpdate(now.getTime())));
      // The scheduler holds everything while paused or updating (scheduler.mjs).
      if (this.paused || this.updateHeld) return;

      step("starting schedules");
      const minute = now.toISOString().slice(0, 16);
      const newMinute = minute !== this.lastMinute;
      this.lastMinute = minute;
      const agent = this.workers.up("agent");
      // A schedule runs on the worker it names, the agent worker by default.
      const roleOf = (schedule) => this.scheduleRole(schedule);
      const due = newMinute
        ? this.schedules().filter((schedule) => schedule.enabled && !schedule.running && this.workers.up(roleOf(schedule)) && cronMatches(parseCron(schedule.cron), now, schedule.timezone)
          && this.needsDef(schedule.def))
        : [];
      // A def that takes no readings calls no agent, so it waits for neither capacity nor budget.
      const free = (schedule) => roleOf(schedule) === "host" || !this.callsAgent(schedule.def);
      for (const schedule of due.filter(free)) {
        await this.runSchedule(schedule, "cron").catch((error) => {
          if (error instanceof WorkerBusy) throw error;
          this.log(`schedule ${schedule.id}: ${error.message}`);
        });
      }
      this.queueSchedules(due.filter((schedule) => !free(schedule)));
      // Oldest first: the line is a queue, not a stack.
      const issues = this.store.listIssues().reverse();
      step("polling delegated issues");
      await this.pollDelegated(issues);
      step("advancing chains");
      // A part for a child is filed only once the part it waits for has landed there.
      await this.advanceChains(issues);
      await this.releaseClosedAfter(issues);
      const ready = this.setup().length === 0;
      const wantsAgent = agent && (this.dueSchedules.size > 0 || issues.some((issue) => ["queued", "ready", "built", "approved"].includes(issue.state)));
      // The capacity check runs on the host worker; without it only an open gate lets work start.
      const gate = () => (host ? this.usageAllows(now.getTime()) : ["off", "open"].includes(this.usage(now.getTime()).state));
      step("checking capacity");
      const agentsAllowed = wantsAgent && !this.flowsChanged ? await gate() : false;
      // Keep the reading fresh while agents work, even with nothing new to start.
      if (host && !wantsAgent && this.store.state.active.some((entry) => entry.role === "agent")) await this.refreshUsage(now.getTime());

      // The lane first (sync, landing); then every free agent slot, by
      // priority, then stage in turn, then age (slots.mjs). Integrate's
      // batch takes a slot like any stage.
      step("clearing stale clone locks");
      await this.clearStaleLocks(this.clock.wall());
      step("driving the lane");
      const toIntegrate = ready && host ? await this.driveLane(issues) : null;
      step("starting work");
      await this.refuseSubmittedPatches(issues);
      await this.fillSlots(issues, { ready, toIntegrate, allowed: agentsAllowed });
      await this.clearTickError();
    } catch (error) {
      if (!(error instanceof WorkerBusy)) {
        await this.recordTickError(error.message);
        this.log(`tick: ${error.message}`);
      }
    } finally {
      // Also paused or after a failed tick: the watchdog is what notices a
      // factory that keeps failing (watchdog.mjs).
      // Then the doctor, for the hung runs it found (doctor.mjs).
      step("noting wait reasons");
      await this.noteWaitReasons(this.store.listIssues().reverse());
      step("running the watchdog and the doctor");
      await this.watch(now.getTime(), this.clock.mono())
        .then(() => this.consultDoctor(now.getTime()))
        .catch((error) => this.log(`watchdog: ${error.message}`));
      this.ticking = false;
      this.tickStep = "";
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
