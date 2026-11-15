// The foreman. It owns the clock, the inbox, and the gates between stages; it
// does none of the work. Each tick it settles runs that finished, starts the
// audits that are due, and moves every task whose next step belongs to the
// factory. Steps that belong to a human wait until the human acts.
//
//   proposed ─accept─▶ queued ─triage─▶ plan_review ─approve─▶ ready
//                        ▲                  │ (low risk skips plan review)
//      needs_info ◀──────┘                  ▼
//   ready ─build─▶ built ─review & merge─▶ review ─approve─▶ approved ─land─▶ done
//                                 └─ low risk, agent says merge, guardrails pass ─┘
//
// The product of a build is a git patch. The review & merge step and the
// landing run one task at a time, so every patch is judged against a base
// that already contains the ones before it.
//
// A failed run parks the task in `attention` with the stage it came from, so
// a human decides what happens next. The factory never retries on its own,
// with one exception: a run that died on a Claude usage limit goes back in
// line and waits for capacity.

import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { cronMatches, nextRun, parseCron } from "./cron.mjs";
import { validatePolicy } from "./config.mjs";
import { forbiddenForFlows, forbiddenForTask, inspectPatch, sensitivePaths } from "./patch.mjs";
import { WorkerBusy } from "./worker.mjs";

const STAGES = {
  triage: { from: "queued", during: "triaging" },
  build: { from: "ready", during: "building" },
  merge: { from: "built", during: "merging" },
  land: { from: "approved", during: "landing" },
};
const AUDIT_DEFS = ["security_audit", "docs_parity", "dependency_audit", "code_health"];
const AUTO_SEVERITIES = ["critical", "high"];
const USAGE_LIMIT = /usage limit|rate.?limit|limit reached|out of (extra )?usage|quota exceeded|credit balance is too low/i;
const REPORT_STATES = ["done", "rejected", "reverted"];
// What the factory proposes on its first start in a repository.
const ADAPT_TITLE = "Adapt the factory workflows to this repository";
const ADAPT_INSTRUCTION = `The workflows in .jaiph/factory/flows are the factory's defaults, just copied into this repository. Adapt them to this repository.

Look at:
- the agent instructions and contribution docs (AGENTS.md, CLAUDE.md, CONTRIBUTING.md, README);
- how the project is built, tested and linted, and what CI runs;
- where source, tests and documentation live;
- any Jaiph workflows that already exist under .jaiph/ outside .jaiph/factory.

Then adjust the prompts and scripts in .jaiph/factory/flows so the builder, the reviewer and the auditors follow this repository's conventions. For example: name the real test commands and directories in the builder's rules, tell the reviewer what this project's maintainers block, point the docs audit at the real documentation, and drop checks that do not apply here. Where an existing workflow or library in .jaiph/ already does a step well, import and call it instead of duplicating it. Update docs_paths and the schedule arguments in .jaiph/factory/factory.json to match.

Keep the factory's convention:
- every def in the contract keeps its name, parameters, and result fields;
- agent work happens in the scratch clone and leaves a patch; no def commits, pushes, or writes to the workspace except the host defs that already do;
- do not remove or weaken the check command, the reviewing agent, or any refusal.

Keep the change small and say in a comment why each adjustment was made. If the defaults already fit, change nothing and say so.`;
const PROBE_EVERY_MS = 10 * 60 * 1000;
const PROBE_FRESH_MS = 15 * 60 * 1000;

export class ActionError extends Error {}

function clip(text, limit) {
  const value = String(text ?? "");
  return value.length > limit ? `${value.slice(0, limit)}\n… (truncated)` : value;
}

export class Factory {
  constructor({ config, store, workers, runs, repo, extensions, log = () => {} }) {
    this.extensions = extensions;
    this.toolsHead = repo.head();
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
  }

  // ---- settings (file defaults, overridden from the UI) -------------------

  get paused() {
    return this.store.meta.paused;
  }

  get policy() {
    return { ...this.config.policy, ...this.store.meta.policy };
  }

  // The command that must pass before a patch can be reviewed or merged.
  get check() {
    return this.store.meta.check ?? this.config.check;
  }

  get baseBranch() {
    return this.repo.branch;
  }

  setPaused(paused, by = "human") {
    this.store.meta.paused = Boolean(paused);
    this.store.saveMeta();
    this.store.logDispatch({ at: new Date().toISOString(), kind: "control", note: paused ? "paused" : "resumed", by });
  }

  updateSettings({ policy, check }) {
    if (policy) {
      const next = { ...this.policy };
      for (const key of ["plan_approval", "proposals", "auto_merge"]) {
        if (policy[key] !== undefined) next[key] = policy[key];
      }
      for (const key of ["max_parallel_builds", "max_runs_per_day", "auto_merge_max_lines", "usage_threshold"]) {
        if (policy[key] !== undefined) next[key] = Number(policy[key]);
      }
      if (policy.usage_gate !== undefined) next.usage_gate = Boolean(policy.usage_gate);
      try {
        this.store.meta.policy = validatePolicy(next);
      } catch (error) {
        throw new ActionError(error.message);
      }
    }
    if (check !== undefined) this.store.meta.check = String(check).trim();
    this.store.saveMeta();
  }

  schedules() {
    return this.config.schedules.map((schedule) => {
      const saved = this.store.meta.schedules[schedule.id] ?? {};
      const cron = saved.cron ?? schedule.cron;
      const enabled = saved.enabled ?? schedule.enabled;
      const next = enabled && !this.paused ? nextRun(cron) : null;
      return {
        ...schedule,
        cron,
        enabled,
        next_run_at: next ? next.toISOString() : null,
        last: saved.last ?? null,
        running: this.store.meta.active.some((entry) => entry.schedule === schedule.id),
      };
    });
  }

  updateSchedule(id, { enabled, cron }) {
    if (!this.config.schedules.some((schedule) => schedule.id === id)) throw new ActionError(`unknown schedule: ${id}`);
    const saved = (this.store.meta.schedules[id] ??= {});
    if (cron !== undefined) {
      try {
        parseCron(cron);
      } catch (error) {
        throw new ActionError(error.message);
      }
      saved.cron = cron;
    }
    if (enabled !== undefined) saved.enabled = Boolean(enabled);
    this.store.saveMeta();
  }

  // ---- connectors (issues in, status back) ---------------------------------

  connectors() {
    return this.config.connectors.map((connector) => {
      const saved = this.store.meta.connectors[connector.id] ?? {};
      const enabled = saved.enabled ?? connector.enabled;
      const project = connector.project || (connector.type === "github" ? this.repo.githubProject() : "");
      const next = enabled && !this.paused ? nextRun(connector.cron) : null;
      return {
        ...connector,
        project,
        enabled,
        next_run_at: next ? next.toISOString() : null,
        last: saved.last ?? null,
        running: this.store.meta.active.some((entry) => entry.connector === connector.id),
      };
    });
  }

  updateConnector(id, { enabled }) {
    if (!this.config.connectors.some((connector) => connector.id === id)) throw new ActionError(`unknown connector: ${id}`);
    const saved = (this.store.meta.connectors[id] ??= {});
    if (enabled !== undefined) saved.enabled = Boolean(enabled);
    this.store.saveMeta();
  }

  async runConnector(connector, by) {
    if (connector.running) throw new ActionError(`${connector.id} is already importing`);
    if (!connector.project) throw new ActionError(`connector "${connector.id}" has no project: set "project" in factory.json, or add a GitHub origin to your checkout`);
    return this.dispatch("import_issues", { connector: connector.type, project: connector.project, filter: connector.label }, { connector: connector.id, by });
  }

  // Files each issue the factory has not seen. An issue is text written by
  // someone else: it arrives as a proposal for a human to accept, unless its
  // author is on the connector's trusted list.
  settleImport(entry, run, status, text) {
    const connector = this.connectors().find((item) => item.id === entry.connector);
    const saved = (this.store.meta.connectors[entry.connector] ??= {});
    const last = { at: new Date().toISOString(), run_id: entry.run_id, status, found: 0, filed: 0, error: "" };
    try {
      if (status !== "succeeded") throw new Error(clip(text, 1500) || `import ${status}`);
      if (!connector) throw new Error("the connector was removed from the config");
      const result = this.parseResult(run);
      const items = Array.isArray(result.items) ? result.items : [];
      last.found = items.length;
      for (const item of items) {
        const key = `${connector.type}:${result.project}#${item.id}`;
        if (this.store.meta.external[key]) continue;
        const author = String(item.author ?? "");
        const trusted = connector.trusted_authors.includes(author);
        const task = this.store.createTask({
          title: item.title || `${connector.type} issue ${item.id}`,
          body: `${item.body || "(The issue has no description.)"}\n\n_Imported from ${item.url || key}, opened by ${author || "unknown"}._`,
          source: connector.type,
          state: trusted ? "queued" : "proposed",
          by: "factory",
        });
        task.external = { connector: connector.id, type: connector.type, project: String(result.project), id: String(item.id), url: String(item.url ?? ""), author, trusted, reported: "" };
        this.store.saveTask(task);
        this.store.meta.external[key] = task.id;
        last.filed += 1;
      }
    } catch (error) {
      last.status = "failed";
      last.error = error.message;
    }
    saved.last = last;
    this.store.saveMeta();
    this.log(`${entry.connector} import ${last.status}: ${last.found} issue(s), ${last.filed} new${last.error ? ` (${last.error.split("\n")[0]})` : ""}`);
  }

  reportMessage(task) {
    if (task.state === "done") {
      return `Jaiph Factory landed a change for this issue as commit \`${task.commit.slice(0, 12)}\` on \`${this.baseBranch}\` (${task.merge?.auto ? "merged automatically: low risk, the reviewing agent recommended it, and the guardrails passed" : "approved by a maintainer"}). It is in the factory's clone and reaches the repository when a maintainer pulls it.${task.review?.summary ? `\n\n${task.review.summary}` : ""}`;
    }
    if (task.state === "reverted") return "The change Jaiph Factory landed for this issue was reverted.";
    const why = [...task.thread].reverse().find((entry) => ["declined", "rejected", "dismissed"].includes(entry.kind))?.text;
    return `Jaiph Factory is not working on this issue.${why ? `\n\n${why}` : ""}`;
  }

  // Tells the tracker how a task ended. Each end state is reported once.
  async reportOutcomes(tasks) {
    for (const task of tasks) {
      const external = task.external;
      if (!external || !REPORT_STATES.includes(task.state) || external.reported === task.state) continue;
      const connector = this.config.connectors.find((item) => item.id === external.connector);
      external.reported = task.state;
      this.store.saveTask(task);
      if (!connector || !connector.write_back) continue;
      await this.dispatch("report_issue", { connector: external.type, project: external.project, external_id: external.id, message: this.reportMessage(task) }, { report_for: task.id, by: "factory" });
    }
  }

  // ---- budget and the Claude usage gate -------------------------------------

  // Agent runs in the last 24 hours. Scripts-only runs are free.
  budget() {
    const used = this.store
      .dispatchesSince(Date.now() - 24 * 3600 * 1000)
      .filter((entry) => entry.kind === "run").length;
    const limit = this.policy.max_runs_per_day;
    return { used, limit, exhausted: used >= limit };
  }

  usage(now = Date.now()) {
    const { usage_gate: enabled, usage_threshold: threshold } = this.policy;
    const last = this.store.meta.usage;
    const age = last ? now - Date.parse(last.at) : Infinity;
    const probing = this.store.meta.active.some((entry) => entry.def === "claude_usage");
    let state = "open";
    if (!enabled) state = "off";
    else if (!last || (last.ok && age >= PROBE_FRESH_MS)) state = "unknown";
    else if (!last.ok) state = "holding";
    return {
      enabled,
      threshold,
      state,
      probing,
      last,
      next_check_at: last && state === "holding" ? new Date(Date.parse(last.at) + PROBE_EVERY_MS).toISOString() : null,
    };
  }

  // True when agent work may start. Otherwise starts a probe when one is due.
  async usageAllows(now = Date.now()) {
    const usage = this.usage(now);
    if (usage.state === "off" || usage.state === "open") return true;
    const due = !usage.last || now - Date.parse(usage.last.at) >= PROBE_EVERY_MS;
    if (due && !usage.probing) await this.dispatch("claude_usage", {}, { by: "factory" });
    return false;
  }

  settleUsage(run, status, text) {
    const { usage_threshold: threshold } = this.policy;
    const record = { at: new Date().toISOString(), ok: false, session: null, week: null, resets: "", detail: "" };
    try {
      if (status !== "succeeded") throw new Error(clip(text, 400) || `probe ${status}`);
      const result = this.parseResult(run);
      record.session = Number(result.session);
      record.week = result.week === null || result.week === undefined ? null : Number(result.week);
      record.resets = String(result.session_resets ?? "");
      const over = [];
      if (record.session > threshold) over.push(`session ${record.session}%`);
      if (record.week !== null && record.week > threshold) over.push(`week ${record.week}%`);
      record.ok = over.length === 0;
      record.detail = record.ok ? "" : `${over.join(", ")} used; the threshold is ${threshold}%`;
    } catch (error) {
      // Fail closed: when usage cannot be read, do not start agent work.
      record.detail = `Could not read Claude usage: ${error.message}`;
    }
    const before = this.store.meta.usage;
    this.store.meta.usage = record;
    this.store.saveMeta();
    if (!before || before.ok !== record.ok) {
      this.log(record.ok ? `Claude usage ok (session ${record.session}%)` : `holding agent work: ${record.detail}`);
    }
  }

  // ---- dispatch ----------------------------------------------------------

  async dispatch(def, args, link) {
    const role = this.workers.roleOf(def);
    const key = `${def}:${link.task ?? link.schedule ?? "manual"}:${Date.now()}`;
    const run = await this.workers.for(def).invoke(def, args, key);
    const entry = { run_id: run.run_id, def, role, started_at: new Date().toISOString(), ...link };
    this.store.addActive(entry);
    // Only agent work counts against the daily budget.
    const free = role === "host" || ["claude_usage", "selfcheck"].includes(def);
    // (Host defs include the connectors: polling a tracker is not agent work.)
    this.store.logDispatch({ at: entry.started_at, kind: free ? "system" : "run", def, run_id: run.run_id, ...link });
    this.log(`started ${def} run ${run.run_id}${link.task ? ` for ${link.task}` : ""}`);
    return run;
  }

  // The clone has one writer at a time: sync, review & merge, landing,
  // revert, and saves all take this lane.
  laneBusy() {
    return this.store.meta.active.some((entry) => entry.lane);
  }

  triageContext(task) {
    const parts = [];
    if (task.plan) parts.push(`Previous plan:\n${task.plan}`);
    if (task.question) parts.push(`You asked: ${task.question}`);
    for (const entry of task.thread.filter((item) => item.by === "human").slice(-6)) {
      parts.push(`Human (${entry.kind}): ${entry.text}`);
    }
    return clip(parts.join("\n\n"), 12000);
  }

  // Puts the task's current patch where the worker that needs it can read
  // it. Agents get this directory read-only.
  handoff(task, def) {
    const patch = this.store.readPatch(task.id);
    if (patch === null) return "";
    const file = join(this.config.handoffDir, `${task.id}.patch`);
    writeFileSync(file, patch);
    return this.workers.for(def).path(file);
  }

  stageCall(stage, task) {
    if (stage === "triage") {
      return ["triage", { id: task.id, title: task.title, body: clip(task.body, 40000), context: this.triageContext(task) }];
    }
    if (stage === "build") {
      const def = task.type === "flows" ? "edit_flows" : "build";
      const prior = task.feedback && !task.fresh ? this.handoff(task, def) : "";
      if (def === "edit_flows") {
        return [def, { id: task.id, instruction: clip(task.body, 20000), feedback: task.feedback, prior_patch: prior }];
      }
      return [def, { id: task.id, title: task.title, plan: task.plan, feedback: task.feedback, check_cmd: this.check, prior_patch: prior }];
    }
    if (stage === "merge") {
      return ["review_merge", {
        id: task.id,
        title: task.title,
        plan: task.plan || task.body,
        patch: this.handoff(task, "review_merge"),
        check_cmd: task.type === "flows" ? "true" : this.check,
        mode: task.approved_patch_id ? "rebase" : "review",
      }];
    }
    return ["land", { id: task.id, patch: this.handoff(task, "land"), base_sha: task.patch.base_sha, kind: task.type }];
  }

  async startStage(stage, task) {
    const { during } = STAGES[stage];
    const from = task.state;
    // Claim first: a crash between the request and the state write must
    // leave the task visibly in flight, never silently runnable twice.
    this.store.transition(task, during, "factory", `starting ${stage === "merge" ? "review & merge" : stage}`);
    try {
      const [def, args] = this.stageCall(stage, task);
      const run = await this.dispatch(def, args, { task: task.id, stage, lane: stage === "merge" || stage === "land" });
      if (stage === "build") task.attempts += 1;
      task.runs.push({ run_id: run.run_id, def, started_at: new Date().toISOString(), status: "running" });
      this.store.saveTask(task);
    } catch (error) {
      this.store.transition(task, from, "factory", `could not start ${stage}: ${error.message}`);
      throw error;
    }
  }

  // ---- settling finished runs --------------------------------------------

  needsAttention(task, from, message, note) {
    task.error = clip(message, 6000);
    task.failed_from = from;
    this.store.transition(task, "attention", "factory", note);
  }

  failTask(task, stage, message) {
    const { from } = STAGES[stage];
    if (stage !== "land" && USAGE_LIMIT.test(message) && task.limit_retries < 3) {
      // Not the task's fault. Put it back in line and make the gate look
      // at usage again before anything else starts.
      task.limit_retries += 1;
      this.store.meta.usage = { at: new Date().toISOString(), ok: false, session: null, week: null, resets: "", detail: "A run stopped on a Claude usage limit." };
      this.store.saveMeta();
      this.store.transition(task, from, "factory", `${stage} stopped on a Claude usage limit; back in line`);
      return;
    }
    this.needsAttention(task, from, message, `${stage === "merge" ? "review & merge" : stage} failed`);
  }

  parseResult(run) {
    try {
      return JSON.parse(run.result_text);
    } catch {
      throw new Error(`run returned no JSON result:\n${clip(run.result_text, 2000)}`);
    }
  }

  settleTriage(task, result) {
    task.kind = String(result.kind ?? "");
    task.risk = result.risk;
    task.summary = String(result.summary ?? "");
    if (result.decision === "ask") {
      task.question = String(result.question ?? "");
      this.store.say(task, "agent", "question", task.question);
      this.store.transition(task, "needs_info", "agent", "triage needs an answer");
      return;
    }
    if (result.decision === "decline") {
      this.store.say(task, "agent", "declined", task.summary);
      this.store.transition(task, "rejected", "agent", "declined at triage");
      return;
    }
    if (result.title) task.title = String(result.title).slice(0, 200);
    task.plan = String(result.plan ?? "");
    task.question = "";
    const gate = this.policy.plan_approval;
    const needsHuman = gate === "always" || (gate === "risky" && task.risk !== "low");
    this.store.transition(
      task,
      needsHuman ? "plan_review" : "ready",
      "agent",
      needsHuman ? `plan needs approval (risk ${task.risk})` : `plan auto-approved (risk ${task.risk})`,
    );
  }

  // Reads the patch a run produced and snapshots it into the ledger. The
  // runs directory is writable by later agent runs; the ledger is not.
  takePatch(task, run, result, stage) {
    const key = this.runs.keyForRunId(run.run_id);
    const text = key ? this.runs.readArtifact(key, "changes.patch") : null;
    if (text === null) throw new Error("the run finished but its changes.patch artifact is missing or too large to review");
    const facts = inspectPatch(text);
    if (facts.paths.length === 0) throw new Error("the run produced a patch that changes no file");
    this.store.savePatch(task.id, text);
    task.patch = {
      stage,
      base_sha: String(result.base_sha ?? ""),
      files: facts.paths.length,
      insertions: facts.insertions,
      deletions: facts.deletions,
      paths: facts.paths.slice(0, 200),
      check: String(result.check ?? ""),
      id: facts.id,
      run_id: run.run_id,
    };
    return facts;
  }

  // The rule that keeps agents out of the factory's own workflows, and a
  // workflow edit out of the project. Returns true when the patch broke it.
  refusesPaths(task, facts, stage) {
    const flows = task.type === "flows";
    const bad = flows ? forbiddenForFlows(facts.paths) : forbiddenForTask(facts.paths);
    if (bad.length === 0) return false;
    this.needsAttention(
      task,
      "ready",
      `${flows
        ? "A workflow edit may only change files under .jaiph/ (and not the run journal or the ledger)."
        : "A task may not change anything under .jaiph/: those are the factory's own workflows. Use \"Edit with a prompt\" on the Flows page for that."}\n\nThe patch touches:\n${bad.slice(0, 30).map((path) => `- ${path}`).join("\n")}`,
      `patch refused after ${stage}: it touches ${flows ? "files outside .jaiph" : ".jaiph"}`,
    );
    return true;
  }

  settleBuild(task, result, run) {
    const facts = this.takePatch(task, run, result, "built");
    task.feedback = "";
    task.fresh = false;
    task.review = null;
    task.merge = null;
    task.approved_patch_id = "";
    if (this.refusesPaths(task, facts, "build")) return;
    this.store.transition(task, "built", "agent", `patch ready: ${facts.paths.length} file(s), +${facts.insertions} −${facts.deletions}; check ${result.check}`);
  }

  // Decides whether a reviewed patch may land with no human. Every
  // condition here is computed by the control plane; none is agent output
  // except the recommendation itself, which can only say no.
  mergeDecision(task, facts) {
    const policy = this.policy;
    const reasons = [];
    if (task.type === "flows") return { auto: false, reasons: ["workflow edits always need a human: these files define the factory's gates"] };
    if (policy.auto_merge === "off") reasons.push("automatic merging is turned off");
    if (task.risk !== "low") reasons.push(`risk is ${task.risk || "unrated"}`);
    if (task.external && !task.external.trusted) reasons.push(`it came from a ${task.external.type} issue by ${task.external.author || "an unknown author"}, who is not in the connector's trusted_authors`);
    if (task.review.recommendation !== "merge") reasons.push(`the reviewing agent says "${task.review.recommendation}"`);
    if (task.patch.check !== "passed") reasons.push(`the check command ${task.patch.check || "did not run"}`);
    if (facts.lines > policy.auto_merge_max_lines) reasons.push(`${facts.lines} changed lines is over the limit of ${policy.auto_merge_max_lines}`);
    const sensitive = sensitivePaths(facts.paths, policy.sensitive_paths);
    if (sensitive.length) reasons.push(`it touches ${sensitive.slice(0, 5).join(", ")}${sensitive.length > 5 ? ", …" : ""}`);
    return { auto: reasons.length === 0, reasons };
  }

  settleMerge(task, result, run) {
    const approved = task.approved_patch_id;
    const facts = this.takePatch(task, run, result, "merged");
    task.review = {
      recommendation: String(result.recommendation ?? "unsure"),
      summary: String(result.summary ?? ""),
      notes: String(result.notes ?? ""),
      conflicts: String(result.conflicts ?? "none"),
      run_id: run.run_id,
    };
    if (this.refusesPaths(task, facts, "review & merge")) return;

    if (approved) {
      // A human approved this change before the base moved. If replaying it
      // changed nothing but line numbers, that approval still stands.
      if (approved === facts.id && task.patch.check === "passed") {
        this.store.transition(task, "approved", "factory", "replayed on the new base unchanged; your approval stands");
        return;
      }
      task.approved_patch_id = "";
      task.merge = { auto: false, reasons: [approved === facts.id ? "the check command fails on the new base" : "the patch changed while it was replayed on a newer base, so it needs your review again"] };
      this.store.transition(task, "review", "factory", task.merge.reasons[0]);
      return;
    }

    task.merge = this.mergeDecision(task, facts);
    if (task.merge.auto) {
      task.approved_patch_id = facts.id;
      this.store.transition(task, "approved", "agent", "low risk, agent recommends merging, guardrails pass: merging without review");
    } else {
      this.store.transition(task, "review", "agent", `needs your review: ${task.merge.reasons.join("; ")}`);
    }
  }

  settleLand(task, result) {
    task.commit = String(result.commit ?? "");
    task.landed_at = new Date().toISOString();
    rmSync(join(this.config.handoffDir, `${task.id}.patch`), { force: true });
    if (task.type === "flows") this.flowsChanged = true;
    this.store.transition(task, "done", "factory", `landed as ${task.commit.slice(0, 10)} on ${this.baseBranch} in the factory's clone`);
  }

  settleAudit(entry, run) {
    const scheduleId = entry.schedule;
    const saved = scheduleId ? (this.store.meta.schedules[scheduleId] ??= {}) : null;
    const last = { at: new Date().toISOString(), run_id: run.run_id, status: run.status, summary: "", filed: 0, findings: 0 };
    try {
      if (run.status !== "succeeded") throw new Error(clip(run.result_text, 1500));
      const result = this.parseResult(run);
      const findings = Array.isArray(result.findings) ? result.findings : [];
      last.summary = String(result.summary ?? "");
      last.findings = findings.length;
      for (const finding of findings) {
        if (this.fileProposal(finding, result.source ?? entry.def, run.run_id)) last.filed += 1;
      }
    } catch (error) {
      last.status = "failed";
      last.summary = error.message;
    }
    if (saved) {
      saved.last = last;
      this.store.saveMeta();
    }
    this.log(`${entry.def} ${last.status}: ${last.findings} finding(s), ${last.filed} new`);
  }

  // Files one audit finding in the inbox unless the same root cause is
  // already there. A finding a human dismissed stays dismissed; one whose
  // fix was delivered is filed again, because it has come back.
  fileProposal(finding, source, runId) {
    const fingerprint = String(finding.fingerprint ?? "");
    const known = fingerprint && this.store.getTask(this.store.meta.fingerprints[fingerprint]);
    if (known && known.state !== "done") return false;
    const auto = this.policy.proposals === "auto" && AUTO_SEVERITIES.includes(finding.severity);
    const body = [
      finding.body,
      finding.location ? `**Location:** \`${finding.location}\`` : "",
      `_Filed by the ${source} audit (run ${runId})._`,
      known ? `_Seen before as ${known.id}, which was delivered. It is back._` : "",
    ].filter(Boolean).join("\n\n");
    this.store.createTask({
      title: finding.title,
      body,
      source: `audit:${source}`,
      state: auto ? "queued" : "proposed",
      severity: finding.severity,
      fingerprint,
      by: "factory",
    });
    return true;
  }

  settleSync(run, status, text) {
    const record = { at: new Date().toISOString(), ok: status === "succeeded", status: "", error: "", upstream: this.repo.upstreamHead() };
    if (record.ok) record.status = String(run.result_text ?? "").split("|")[0];
    else record.error = clip(text, 1500) || `sync ${status}`;
    this.store.meta.sync = record;
    this.store.saveMeta();
    if (record.ok && record.status !== "in-sync" && record.status !== "ahead") this.flowsChanged = true;
    this.log(record.ok ? `synced with your ${this.baseBranch}: ${record.status}` : `sync failed: ${record.error}`);
  }

  settleSave(entry, run, status, text) {
    const record = { at: new Date().toISOString(), status, error: "", commit: "", files: entry.files ?? [] };
    if (status === "succeeded") {
      try {
        record.commit = String(this.parseResult(run).commit ?? "");
      } catch (error) {
        record.status = "failed";
        record.error = error.message;
      }
      this.flowsChanged = true;
    } else {
      record.error = clip(text, 6000) || `save ${status}`;
    }
    rmSync(join(this.config.handoffDir, entry.save_dir ?? "missing"), { recursive: true, force: true });
    this.store.meta.saves[entry.run_id] = record;
    const ids = Object.keys(this.store.meta.saves);
    for (const id of ids.slice(0, Math.max(0, ids.length - 30))) delete this.store.meta.saves[id];
    this.store.saveMeta();
  }

  settleRevert(entry, run, status, text) {
    const task = this.store.getTask(entry.task);
    if (!task) return;
    if (status !== "succeeded") {
      this.store.say(task, "factory", "undo failed", clip(text, 2000) || `revert ${status}`);
      return;
    }
    try {
      task.reverted_by = String(this.parseResult(run).commit ?? "");
    } catch {
      task.reverted_by = "unknown";
    }
    if (task.type === "flows") this.flowsChanged = true;
    this.store.transition(task, "reverted", "human", `reverted by ${task.reverted_by.slice(0, 10)}`);
  }

  async settle(entry) {
    const worker = this.workers.byRole(entry.role ?? "agent");
    const run = await worker.getRun(entry.run_id);
    if (run && run.status === "running") return;
    this.store.removeActive(entry.run_id);
    const status = run ? run.status : "interrupted";
    const text = run ? run.result_text : "The worker no longer knows this run. It was probably restarted mid-run.";

    if (entry.def === "revert") return this.settleRevert(entry, run, status, text);
    if (entry.def === "pull_into") {
      this.store.meta.pull = { at: new Date().toISOString(), ok: status === "succeeded", error: status === "succeeded" ? "" : clip(text, 1500) };
      this.store.saveMeta();
      return;
    }
    if (entry.task) {
      const task = this.store.getTask(entry.task);
      if (!task || task.state !== STAGES[entry.stage].during) return;
      const record = task.runs.find((item) => item.run_id === entry.run_id);
      if (record) record.status = status;
      if (status !== "succeeded") {
        this.failTask(task, entry.stage, text || `run ${status}`);
        return;
      }
      try {
        const result = this.parseResult(run);
        if (entry.stage === "triage") this.settleTriage(task, result);
        else if (entry.stage === "build") this.settleBuild(task, result, run);
        else if (entry.stage === "merge") this.settleMerge(task, result, run);
        else this.settleLand(task, result);
        task.limit_retries = 0;
      } catch (error) {
        this.failTask(task, entry.stage, error.message);
      }
    } else if (AUDIT_DEFS.includes(entry.def)) {
      this.settleAudit(entry, run ?? { run_id: entry.run_id, status, result_text: text });
    } else if (entry.def === "import_issues") {
      this.settleImport(entry, run, status, text);
    } else if (entry.def === "report_issue") {
      const task = this.store.getTask(entry.report_for);
      if (task && status !== "succeeded") this.store.say(task, "factory", "could not report to the tracker", clip(text, 800) || `report ${status}`);
    } else if (entry.def === "claude_usage") {
      this.settleUsage(run, status, text);
    } else if (entry.def === "sync") {
      this.settleSync(run, status, text);
    } else if (entry.def === "save_files") {
      this.settleSave(entry, run, status, text);
    } else if (entry.def === "selfcheck" && status === "succeeded") {
      try {
        this.store.meta.env = { ...this.parseResult(run), checked_at: new Date().toISOString() };
        this.store.saveMeta();
      } catch {
        // A malformed selfcheck only costs the environment panel.
      }
    } else if (entry.def === "agent_ping") {
      this.store.meta.agent = { at: new Date().toISOString(), ok: status === "succeeded", detail: clip(text, 400), run_id: entry.run_id };
      this.store.saveMeta();
    }
  }

  // ---- intake --------------------------------------------------------------

  // Any *.md or *.txt file dropped into the inbox folder becomes a task:
  // first line is the title, the rest is the body.
  ingestDropFolder() {
    const dir = join(this.store.dir, "inbox");
    for (const name of readdirSync(dir)) {
      if (!/\.(md|txt)$/i.test(name)) continue;
      const path = join(dir, name);
      try {
        const text = readFileSync(path, "utf8");
        const [first, ...rest] = text.split("\n");
        const title = first.replace(/^#+\s*/, "").trim() || name;
        this.store.createTask({ title, body: rest.join("\n").trim(), source: "file", by: "file" });
        renameSync(path, join(dir, "processed", `${Date.now()}-${name}`));
      } catch (error) {
        this.log(`could not ingest ${name}: ${error.message}`);
      }
    }
  }

  createFlowEdit(instruction) {
    const text = String(instruction ?? "").trim();
    if (!text) throw new ActionError("say what should change in the workflows");
    const title = `Edit flows: ${text.split("\n")[0]}`.slice(0, 120);
    // A workflow edit skips triage: the instruction is the plan, and the
    // result always goes to a human.
    return this.store.createTask({ title, body: text, source: "flows", state: "ready", type: "flows", plan: text, risk: "high", by: "human" });
  }

  // On the first start in a repository, propose adapting the default
  // workflows to it. It is a proposal: nothing runs until a human accepts,
  // and the result is a patch the human reviews like any workflow edit.
  proposeAdaptation() {
    if (this.store.meta.adapt_proposed || this.store.listTasks().length) return;
    this.store.meta.adapt_proposed = true;
    this.store.createTask({ title: ADAPT_TITLE, body: ADAPT_INSTRUCTION, source: "init", state: "proposed", type: "flows", plan: ADAPT_INSTRUCTION, risk: "high", by: "factory" });
  }

  // ---- files edited in the UI ---------------------------------------------------

  // Hands edited files to the host def that validates and commits them.
  // Returns the run to poll.
  async saveFiles(files, message, remove = []) {
    if (this.laneBusy()) throw new ActionError("the factory is writing to its clone right now; try again in a moment");
    const name = `save-${Date.now()}`;
    const dir = join(this.config.handoffDir, name);
    for (const file of files) {
      const target = join(dir, file.path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, file.content);
    }
    if (remove.length) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "factory-delete.txt"), `${remove.join("\n")}\n`);
    }
    try {
      return await this.dispatch("save_files", { source_dir: dir, message }, {
        by: "human", lane: true, save_dir: name, files: [...files.map((file) => file.path), ...remove],
      });
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  }

  async pullIntoWorkspace() {
    if (this.laneBusy()) throw new ActionError("the factory is writing to its clone right now; try again in a moment");
    return this.dispatch("pull_into", { target: this.config.workspace, branch: this.baseBranch }, { by: "human", lane: true });
  }

  async retrySync() {
    if (this.laneBusy()) throw new ActionError("the factory is writing to its clone right now; try again in a moment");
    return this.dispatch("sync", { upstream: this.config.workspace, branch: this.baseBranch }, { by: "human", lane: true });
  }

  // ---- the tick --------------------------------------------------------------

  async runSchedule(schedule, by) {
    if (this.store.meta.active.some((entry) => entry.schedule === schedule.id)) {
      throw new ActionError(`${schedule.id} is already running`);
    }
    return this.dispatch(schedule.def, schedule.args, { schedule: schedule.id, by });
  }

  // Things a human must set up before the factory builds anything.
  setup() {
    const missing = [];
    if (!this.check) missing.push({ key: "check", text: "Set the check command: the command that must pass before a patch is reviewed or merged. The factory does not build without one." });
    return missing;
  }

  syncProblem() {
    const sync = this.store.meta.sync;
    return sync && !sync.ok && sync.upstream === this.repo.upstreamHead() ? sync.error : "";
  }

  // One step in the lane that writes to the clone. Returns after starting
  // at most one run.
  async driveLane(tasks, agentsAllowed) {
    if (this.laneBusy()) return;
    if (this.repo.needsSync()) {
      // A sync that failed is not repeated until your branch moves again.
      if (!this.syncProblem()) {
        await this.dispatch("sync", { upstream: this.config.workspace, branch: this.baseBranch }, { by: "factory", lane: true });
      }
      return;
    }
    const head = this.repo.head();
    const approved = tasks.find((task) => task.state === "approved");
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
    const built = tasks.find((task) => task.state === "built");
    if (built && agentsAllowed && !this.budget().exhausted) await this.startStage("merge", built);
  }

  async applyFlowChanges() {
    if (!this.flowsChanged) return;
    if (!this.workers.docker) {
      // A local worker reloads its files on change.
      this.flowsChanged = false;
      return;
    }
    if (this.store.meta.active.some((entry) => entry.role !== "host")) return;
    this.flowsChanged = false;
    this.log("workflows changed; restarting the agent worker");
    await this.workers.agent.restart();
  }

  async tick(now = new Date()) {
    if (this.ticking) return;
    this.ticking = true;
    try {
      this.ingestDropFolder();
      for (const entry of [...this.store.meta.active]) await this.settle(entry);
      // The tool lists the agents load follow what is committed in the clone.
      const head = this.repo.head();
      if (head !== this.toolsHead) {
        this.toolsHead = head;
        this.extensions.writeStepConfigs();
      }
      await this.applyFlowChanges();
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
      const tasks = this.store.listTasks().reverse();
      await this.reportOutcomes(tasks);
      const ready = this.setup().length === 0;
      const wantsAgent = due.length > 0 || tasks.some((task) => ["queued", "ready", "built"].includes(task.state));
      const agentsAllowed = wantsAgent && !this.flowsChanged ? await this.usageAllows(now.getTime()) : false;

      if (agentsAllowed) {
        for (const schedule of due) {
          if (this.budget().exhausted) break;
          await this.runSchedule(schedule, "cron");
        }
      }
      if (ready) await this.driveLane(tasks, agentsAllowed);
      if (agentsAllowed) {
        const building = tasks.filter((task) => task.state === "building").length;
        let slots = this.policy.max_parallel_builds - building;
        for (const task of tasks) {
          if (this.budget().exhausted) break;
          if (task.state === "queued") await this.startStage("triage", task);
          else if (task.state === "ready" && slots > 0 && ready) {
            slots -= 1;
            await this.startStage("build", task);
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

  // ---- human actions ---------------------------------------------------------

  act(id, action, { text = "", plan, fresh = false } = {}) {
    const task = this.store.getTask(id);
    if (!task) throw new ActionError(`no such task: ${id}`);
    const note = String(text).trim();
    const expect = (...states) => {
      if (!states.includes(task.state)) {
        throw new ActionError(`"${action}" is not available while ${task.id} is ${task.state}`);
      }
    };
    const requireNote = (what) => {
      if (!note) throw new ActionError(`${what} is required`);
    };

    switch (action) {
      case "comment":
        requireNote("a comment");
        this.store.say(task, "human", "comment", note);
        break;
      case "accept":
        expect("proposed");
        // A workflow edit has no triage: the instruction is the plan.
        this.store.transition(task, task.type === "flows" ? "ready" : "queued", "human", "proposal accepted");
        break;
      case "dismiss":
        expect("proposed");
        if (note) this.store.say(task, "human", "dismissed", note);
        this.store.transition(task, "rejected", "human", "proposal dismissed");
        break;
      case "answer":
        expect("needs_info");
        requireNote("an answer");
        this.store.say(task, "human", "answer", note);
        this.store.transition(task, "queued", "human", "question answered");
        break;
      case "approve_plan":
        expect("plan_review");
        if (typeof plan === "string" && plan.trim() && plan !== task.plan) {
          task.plan = plan;
          this.store.say(task, "human", "edited plan", "The plan was edited before approval.");
        }
        this.store.transition(task, "ready", "human", "plan approved");
        break;
      case "revise_plan":
        expect("plan_review");
        requireNote("feedback for the new plan");
        this.store.say(task, "human", "plan feedback", note);
        this.store.transition(task, "queued", "human", "plan sent back for revision");
        break;
      case "approve":
        expect("review");
        if (task.patch?.check !== "passed" && task.type !== "flows") {
          throw new ActionError("the check command does not pass on this patch; request changes or reject it");
        }
        // What you approve is this exact change. If it has to be replayed
        // on a newer base and comes out different, it returns to you.
        task.approved_patch_id = task.patch.id;
        this.store.transition(task, "approved", "human", "patch approved");
        break;
      case "request_changes":
        expect("review", "attention");
        requireNote("the requested changes");
        task.feedback = note;
        task.fresh = Boolean(fresh) || !task.patch;
        task.error = "";
        task.approved_patch_id = "";
        this.store.say(task, "human", "requested changes", note);
        this.store.transition(task, "ready", "human", "changes requested");
        break;
      case "reject":
        expect("plan_review", "review", "needs_info", "attention", "queued", "ready", "built");
        if (note) this.store.say(task, "human", "rejected", note);
        this.store.transition(task, "rejected", "human", "rejected");
        break;
      case "retry":
        expect("attention");
        task.error = "";
        task.fresh = Boolean(fresh);
        task.limit_retries = 0;
        this.store.transition(task, task.failed_from || "queued", "human", fresh ? "retry from a clean base" : "retry");
        break;
      case "reopen":
        expect("rejected");
        if (note) this.store.say(task, "human", "reopened", note);
        this.store.transition(task, task.type === "flows" ? "ready" : "queued", "human", "reopened");
        break;
      default:
        throw new ActionError(`unknown action: ${action}`);
    }
    return task;
  }

  // Undo a landed task with a revert commit in the clone.
  async undo(id) {
    const task = this.store.getTask(id);
    if (!task) throw new ActionError(`no such task: ${id}`);
    if (task.state !== "done" || !task.commit) throw new ActionError(`${id} has not landed, so there is nothing to undo`);
    if (this.laneBusy()) throw new ActionError("the factory is writing to its clone right now; try again in a moment");
    return this.dispatch("revert", { id: task.id, commit: task.commit }, { task: task.id, by: "human", lane: true });
  }

  async cancelTask(id) {
    const task = this.store.getTask(id);
    if (!task) throw new ActionError(`no such task: ${id}`);
    const entry = this.store.meta.active.find((item) => item.task === id);
    if (!entry) throw new ActionError(`${id} has no run in flight`);
    await this.workers.byRole(entry.role).cancel(entry.run_id);
  }
}
