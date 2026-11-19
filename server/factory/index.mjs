// The foreman. It owns the clock, the inbox, and the gates between stages; it
// does none of the work. Each tick it settles runs that finished, starts the
// audits that are due, and moves every issue whose next step belongs to the
// factory. Steps that belong to a human wait until the human acts.
//
//   proposed ─accept─▶ queued ─triage─▶ plan_review ─approve─▶ ready
//                        ▲         │        │ (risk within the threshold skips plan review)
//      needs_info ◀──────┘         │        ▼
//                                  └─▶ split: the request became other issues
//   ready ─build─▶ built ─review & merge─▶ review ─approve─▶ approved ─land─▶ done
//                                 └─ risk within threshold, agent says merge, guardrails pass ─┘
//
// The product of a build is a git patch. The review & merge step and the
// landing run one issue at a time, so every patch is judged against a base
// that already contains the ones before it.
//
// A failed run parks the issue in `attention` with the stage it came from, so
// a human decides what happens next. The factory never retries on its own,
// with one exception: a run that died on a Claude usage limit goes back in
// line and waits for capacity.

import { cronMatches, nextRun, parseCron } from "../core/cron.mjs";
import { ActionError } from "../core/errors.mjs";
import { clip } from "../core/text.mjs";
import { WorkerBusy } from "../workers/index.mjs";
import { migratePolicy, validatePolicy } from "../workspace/index.mjs";
import { TOPICS } from "./topics.mjs";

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
    this.flowsChanged = false;
    // "claude" or "cursor": where agent work goes, decided by the usage gate.
    this.backend = "claude";
  }

  get paused() {
    return this.store.state.paused;
  }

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

  updateSettings({ policy, check }) {
    if (policy) {
      const next = { ...this.policy };
      for (const key of ["proposals", "auto_merge", "fallback"]) {
        if (policy[key] !== undefined) next[key] = policy[key];
      }
      for (const key of ["max_parallel_builds", "max_runs_per_day", "auto_merge_max_lines", "max_review_fixes", "usage_threshold", "risk_threshold"]) {
        if (policy[key] !== undefined) next[key] = Number(policy[key]);
      }
      if (policy.usage_gate !== undefined) next.usage_gate = Boolean(policy.usage_gate);
      if (policy.fallback_models !== undefined) next.fallback_models = { ...next.fallback_models, ...policy.fallback_models };
      try {
        this.store.state.policy = validatePolicy(next);
      } catch (error) {
        throw new ActionError(error.message);
      }
    }
    if (check !== undefined) this.store.state.check = String(check).trim();
    this.store.saveState();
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

  updateSchedule(id, { enabled, cron }) {
    if (!this.config.schedules.some((schedule) => schedule.id === id)) throw new ActionError(`unknown schedule: ${id}`);
    const saved = (this.store.state.schedules[id] ??= {});
    if (cron !== undefined) {
      try {
        parseCron(cron);
      } catch (error) {
        throw new ActionError(error.message);
      }
      saved.cron = cron;
    }
    if (enabled !== undefined) saved.enabled = Boolean(enabled);
    this.store.saveState();
  }

  // Agent runs in the last 24 hours. Scripts-only runs are free.
  budget() {
    const used = this.store
      .dispatchesSince(Date.now() - 24 * 3600 * 1000)
      .filter((entry) => entry.kind === "run").length;
    const limit = this.policy.max_runs_per_day;
    return { used, limit, exhausted: used >= limit };
  }

  // Agent work goes to the Cursor worker while the usage gate has switched
  // to it (`this.backend`, set each tick); scripts always run on the host.
  async dispatch(def, args, link) {
    const cursor = this.workers.roleOf(def) === "agent" && this.backend === "cursor";
    const role = cursor ? "fallback" : this.workers.roleOf(def);
    if (cursor) args = this.cursorArgs(args);
    const key = `${def}:${link.issue ?? link.schedule ?? "manual"}:${Date.now()}`;
    const run = await this.workers.byRole(role).invoke(def, args, key);
    if (cursor) this.countCursorRun();
    const entry = { run_id: run.run_id, def, role, started_at: new Date().toISOString(), ...link };
    this.store.addActive(entry);
    // Only agent work counts against the daily budget.
    const free = role === "host" || ["claude_usage", "selfcheck"].includes(def);
    // (Host defs include the connectors: polling a tracker is not agent work.)
    this.store.logDispatch({ at: entry.started_at, kind: free ? "system" : "run", def, run_id: run.run_id, ...link });
    this.log(`started ${def} run ${run.run_id}${link.issue ? ` for ${link.issue}` : ""}`);
    return run;
  }

  // The clone has one writer at a time: sync, review & merge, landing,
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
      }
      return;
    }
    const head = this.repo.head();
    const approved = issues.find((issue) => issue.state === "approved");
    if (approved) {
      if (approved.patch.base_sha !== head) {
        // The clone moved since this patch was merged against it. Replay
        // it; the approval survives only if the change is the same.
        this.store.transition(approved, "built", "factory", "the base moved since review; replaying the patch");
        return;
      }
      await this.startStage("land", approved);
      return;
    }
    const built = issues.find((issue) => issue.state === "built");
    if (built && agentsAllowed && !this.budget().exhausted) await this.startStage("merge", built);
  }

  async applyFlowChanges() {
    if (!this.flowsChanged) return;
    if (!this.workers.docker) {
      // A local worker reloads its files on change.
      this.flowsChanged = false;
      return;
    }
    if (this.store.state.active.some((entry) => entry.role !== "host")) return;
    this.flowsChanged = false;
    this.log("workflows changed; restarting the agent worker");
    await this.workers.agent.restart();
    if (this.workers.fallback?.url) await this.workers.fallback.restart();
  }

  async tick(now = new Date()) {
    if (this.ticking) return;
    this.ticking = true;
    try {
      this.ingestDropFolder();
      for (const entry of [...this.store.state.active]) await this.settle(entry);
      await this.applyFlowChanges();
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
      // Oldest first: the inbox is a queue, not a stack.
      const issues = this.store.listIssues().reverse();
      await this.reportOutcomes(issues);
      const ready = this.setup().length === 0;
      const wantsAgent = due.length > 0 || issues.some((issue) => ["queued", "ready", "built"].includes(issue.state));
      const agentsAllowed = wantsAgent && !this.flowsChanged ? await this.usageAllows(now.getTime()) : false;
      if (agentsAllowed) this.backend = agentsAllowed;
      // Keep the reading fresh while agents work, even with nothing new to start.
      if (!wantsAgent && this.store.state.active.some((entry) => entry.role === "agent")) await this.refreshUsage(now.getTime());

      if (agentsAllowed) {
        for (const schedule of due) {
          if (this.budget().exhausted) break;
          await this.runSchedule(schedule, "cron");
        }
      }
      if (ready) await this.driveLane(issues, agentsAllowed);
      if (agentsAllowed) {
        const building = issues.filter((issue) => issue.state === "building").length;
        let slots = this.policy.max_parallel_builds - building;
        for (const issue of issues) {
          if (this.budget().exhausted) break;
          if (issue.state === "queued") await this.startStage("triage", issue);
          else if (issue.state === "ready" && slots > 0 && ready) {
            // Triage can order the issues it splits a request into.
            if (this.waitingFor(issue) || issue.state !== "ready") continue;
            slots -= 1;
            await this.startStage("build", issue);
          }
        }
      }
      this.lastError = "";
    } catch (error) {
      if (!(error instanceof WorkerBusy)) {
        this.lastError = error.message;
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
