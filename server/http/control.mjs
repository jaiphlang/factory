// Routes for the factory as a whole: its status, progress and activity feed,
// the pause switch, the tree of factories, what waits for a human below it,
// the read-only data of those factories (one issue action excepted), settings
// (child factories among them), schedules, the clone, and the related repositories.

import { join } from "node:path";

import { calibrationOf } from "../core/calibration.mjs";
import { HttpError } from "../core/errors.mjs";
import { redactTree } from "../core/ship-env.mjs";
import { HUMAN_STATES } from "../ledger/index.mjs";
import { foldSettle, settleLine } from "../../web/lib/settle-fold.js";
import { health } from "./health.mjs";
import { issueCard } from "./issues.mjs";

export function status({ config, store, factory, workers, runs, repo, context, accounts: signIn }) {
  const issues = store.listIssues();
  const counts = {};
  for (const issue of issues) counts[issue.state] = (counts[issue.state] ?? 0) + 1;
  const waits = factory.allWaits();
  const gate = factory.policyGate();
  const local = factory.localStatus?.() ?? { overrides: [], loose: [] };
  const body = {
    project: config.project,
    version: config.version ?? "",
    paused: factory.paused,
    demo: config.demo,
    auth: Boolean(config.token),
    // env, stored, off or none; with off or none the UI shows a banner.
    auth_mode: config.tokenSource,
    // Sign-in with GitHub: { enabled, callback_url, scope, ... } or { enabled: false } (accounts.mjs).
    accounts: signIn?.info() ?? { enabled: false },
    isolation: config.isolation,
    // This run's image; the saved setting ("" for none) and the image the
    // next start uses. When next differs, a restart applies it.
    worker_image: config.workerImage,
    worker_image_saved: config.workerImageSetting,
    worker_image_next: factory.nextWorkerImage(),
    // Whether the launcher starts the factory again after POST /api/restart.
    restartable: config.supervised,
    // problems: a worker on the last good workflows, keeping its old defs,
    // or down (server/workers/index.mjs); issue: the one fixing the workflows.
    worker: { restarts: workers.restarts, log: workers.lines.slice(-40), problems: workers.problems(), issue: factory.loadIssue()?.id ?? "" },
    // The remote agent worker for Settings: host, ssh arguments, host key
    // and state; null when agents run on this machine.
    worker_remote: workers.remoteInfo?.() ?? null,
    env: store.state.env,
    agent: store.state.agent ?? null,
    policy: gate.policy,
    // Where each merge value came from, for a child. Null when this factory
    // has no parent. Notes name a looser own value that was ignored.
    policy_sources: gate.sources,
    policy_notes: gate.notes,
    policy_held: gate.held,
    policy_stale: gate.stale,
    // Per scorer (confidence, quality, safety): its file, and the passing
    // score and lowest passing label the gate took from it, or the error
    // that left the policy value in place (docs/scores.md#the-scorer-files).
    scorers: gate.scorers ?? {},
    // Keys set in state/local.json, and the ones that loosen landing.
    overrides: local.overrides,
    loose: local.loose,
    // The agent slots in effect, the saved max_agents, and notes for Settings.
    agents: factory.agentSlots(),
    base_branch: factory.baseBranch,
    check: factory.check,
    // Child factories, without their tokens.
    children: factory.children(),
    setup: factory.setup(),
    usage: factory.usage(),
    clone: {
      path: config.cloneDir,
      workspace: config.workspace,
      head: repo.head(),
      ahead: repo.ahead(),
      // Every commit ahead, newest first: the issue it landed ({ id, title,
      // commit }), or the commit itself ({ commit, subject, label }).
      ahead_issues: aheadIssues(repo, issues),
      // Landed issues the next ship carries, and the last ship
      // ({ commit, at, issues?, commits? }) or null.
      landed_waiting: factory.landedWaiting(issues),
      last_ship: factory.lastShip(),
      needs_sync: repo.needsSync(),
      sync_error: factory.syncProblem(),
      // The last sync: { at, since (when a failing sync's error first appeared), ok, status (in-sync, fast-forwarded, rebased,
      // unresolved, failed or invalid), error, summary, upstream }, or null.
      sync: store.state.sync ?? null,
      // The last Ship and its outcome, or the one queued; ship: what the
      // Ship button runs and says it does.
      pull: store.state.pull ?? null,
      ship: factory.shipInfo(),
      busy: factory.laneBusy(),
      // A save (Skills, Flows, Settings) is refused while this is true.
      writing: factory.cloneWriting(),
    },
    // The commit each half runs and the clone's newer factory code, or null
    // when the factory does not run from the checkout it works on.
    code: factory.codeStatus(),
    // A newer release: its changelog, whether Update is on and the reason when it is off,
    // and the wait in progress. Served from memory; null when there is none.
    update: factory.updateStatus(),
    // Defs this code called that the workflows lack, each in one sentence.
    missing_defs: [...factory.missingDefs].map((def) => factory.missingDefNote(def)),
    context: context ? context.list() : [],
    // The read-only snapshot of this factory's newest landed commit. A
    // sibling reads it through its parent (server/factory/descendants.mjs).
    landed: context?.landed?.info() ?? null,
    config_file: config.configFile,
    flows: config.flowsRel,
    budget: factory.budget(),
    counts,
    // How many issues wait, by kind; a blocked issue is never a slot wait.
    waiting: factory.waitCounts(issues, waits),
    needs_you: issues.filter((issue) => HUMAN_STATES.includes(issue.state)).map((issue) => issueCard(issue, waits[issue.id] ?? null)),
    in_flight: inFlight(store.state.active, issues, runs),
    // Why nothing runs ({ code, text }), or null.
    idle: factory.idleReason(),
    // The freeze sentence for the merge and land station keys, or null.
    lane_hold: factory.laneHoldStatus(),
    // Findings, the last watchdog and doctor interventions, and why nothing runs.
    health: health({ store, factory }),
    // Landed and rejected issues by score band, for the Settings table.
    calibration: calibrationOf(issues),
    // What the watchdog flags now, for diagnosis (server/factory/watchdog.mjs).
    symptoms: factory.symptoms(),
    // Issues that wait for each other in a circle, as a sentence, or "".
    wait_cycle: factory.waitCycle ?? "",
    last_error: factory.lastError,
    // When that error first appeared, or "".
    last_error_at: factory.lastError && factory.errorRun?.since ? new Date(factory.errorRun.since).toISOString() : "",
    last_error_details: factory.lastErrorDetails ?? "",
    ledger: store.dir,
    drop_folder: join(store.dir, "inbox"),
  };
  return redactTree(body, config.shipSecrets ?? store.secretValues ?? []);
}

// Running entries with their run key and, for issue runs, the issue title.
export function inFlight(active, issues, runs) {
  return active.map((entry) => {
    const title = entry.issue ? issues.find((issue) => issue.id === entry.issue)?.title : undefined;
    return { ...entry, ...(title ? { title } : {}), key: runs.keyForRunId(entry.run_id, { key: entry.key, def: entry.def }) };
  });
}

// What made a commit that landed no issue, from the subject the factory
// gives it (settings.mjs, schedules.mjs, http/files.mjs, git.jh), or "".
const COMMIT_LABELS = [
  ["Settings", /^(Change settings|(Add|Change|Rename|Remove) the .+ schedule|Move settings)/],
  ["Flows", /^(Edit .+ in the factory UI|Keep this repository's .+ workflow file)/],
  ["Sync", /^Merge .+ into the factory clone/],
  ["Undo", /^Revert "/],
];
export const commitLabel = (subject) => COMMIT_LABELS.find(([, pattern]) => pattern.test(subject))?.[0] ?? "";

export function aheadIssues(repo, issues) {
  return repo.aheadLog().flatMap(({ sha, subject }) => {
    const landed = issues.filter((issue) => issue.commit === sha);
    if (landed.length) return landed.map((issue) => ({ id: issue.id, title: issue.title, commit: sha }));
    return [{ commit: sha, subject, label: commitLabel(subject) }];
  });
}

// One Floor row per history entry, except a triage settle: its field
// changes fold into the state-change so Load more cannot split it.
function issueActivity(issue) {
  const items = (issue.history ?? []).map((entry) => ({ kind: entry.field ? "field" : "state", entry }));
  return foldSettle(items).map(({ entry, fields }) => {
    const text = fields
      ? settleLine(entry.note || `${entry.from} → ${entry.to}`, fields)
      : entry.field
        ? `${entry.field} ${entry.from} → ${entry.to}`
        : entry.note || `${entry.from} → ${entry.to}`;
    return { at: entry.at, issue: issue.id, title: issue.title, by: entry.by, text, state: entry.field ? undefined : entry.to };
  });
}

// From the history log's newest rows (store.historyRows), grouped by issue,
// not every issue's whole history.
export function activityEvents({ store }) {
  const events = [];
  const rows = store.historyRows?.() ?? store.listIssues().flatMap((issue) => (issue.history ?? []).map((entry) => ({ ...entry, issue: issue.id, title: issue.title })));
  const byIssue = new Map();
  for (const { issue: id, title, ...entry } of rows) {
    if (!byIssue.has(id)) byIssue.set(id, { id, title: title ?? store.getIssue?.(id)?.title ?? "", history: [] });
    byIssue.get(id).history.push(entry);
  }
  for (const issue of byIssue.values()) {
    for (const row of issueActivity(issue)) events.push(row);
  }
  for (const entry of store.dispatches().slice(-200)) {
    // `tag` is what the entry was logged with: its kind, or the def for a scheduled run. Old entries may have neither.
    if (entry.kind === "control") events.push({ at: entry.at, by: entry.by, text: `factory ${entry.note}`, tag: "factory" });
    else if (["child", "archive", "ship", "batch", "integrate"].includes(entry.kind)) events.push({ at: entry.at, by: entry.by, text: entry.note, tag: entry.kind === "batch" ? "integrate" : entry.kind });
    else if (entry.kind === "watchdog") events.push({ at: entry.at, by: entry.by, text: entry.note, ...(entry.issue ? { issue: entry.issue, title: store.getIssue(entry.issue)?.title } : { tag: entry.kind }) });
    else if (entry.schedule) events.push({ at: entry.at, by: entry.by ?? "cron", text: `started ${entry.def} (${entry.schedule})`, run_id: entry.run_id, ...(entry.def ? { tag: entry.def } : {}) });
  }
  return redactTree(events.sort((a, b) => (a.at < b.at ? 1 : -1)).slice(0, 80), store.secretValues ?? []);
}

// Settings kept in factory.json.
const FILE_SETTINGS = ["policy", "check", "worker_image", "add_context", "edit_context", "remove_context"];

// A level count from the query string; anything else is left to the default.
const levels = (value) => (value === null || value === "" ? undefined : Number(value));

export async function controlRoutes(ctx, { method, head, id, sub, rest, url, body, send, principal, by = "human" }) {
  const { factory, repo, context } = ctx;
  if (head === "status" && method === "GET") {
    const payload = status(ctx);
    // Who is asking, for the top bar; the token has no login.
    if (payload.accounts.enabled) payload.accounts.user = { login: principal?.login ?? "", role: principal?.role ?? "" };
    return send(200, payload);
  }
  if (head === "activity" && method === "GET") return send(200, { events: activityEvents(ctx) });

  // The tree of factories, and starting or stopping a direct child.
  if (head === "factories") {
    if (!id && method === "GET") {
      const { searchParams } = url;
      return send(200, await factory.factoryTree({ down: levels(searchParams.get("down")), up: levels(searchParams.get("up")) }));
    }
    if (id && (sub === "start" || sub === "stop") && method === "POST") {
      const child = sub === "start" ? await factory.startChild(id, by) : await factory.stopChild(id, by);
      return send(200, { child });
    }
  }
  // What this factory is doing, what waits for a human below it, and the
  // data of those factories. GET is the read. POST is one issue action
  // (needs.mjs); every other write is refused.
  if (head === "needs" && !id && method === "GET") return send(200, await factory.waitingIssues());
  if (head === "progress" && method === "GET") return send(200, factory.ownProgress());
  if (head === "children") {
    if (method === "POST") return send(200, await factory.actOnChild([id, sub, ...rest].filter((part) => part !== undefined), body, by));
    if (method !== "GET") throw new HttpError(405, "child factory data is read-only");
    if (!id) return send(200, await factory.descendants());
    return send(200, await factory.readChild([id, sub, ...rest].filter((part) => part !== undefined)));
  }
  if (head === "pause" && method === "POST") {
    await factory.setPaused(body.paused, by);
    return send(200, { paused: factory.paused });
  }
  if (head === "restart" && method === "POST") {
    await factory.prepareRestart(by);
    send(202, { restarting: true });
    ctx.restart();
    return true;
  }
  // Update to the newer release: waits until no run is in flight (a second
  // POST to cancel stops the wait). A refusal carries the plain reason.
  if (head === "update" && method === "POST") {
    if (id === "cancel") await factory.cancelUpdate(by);
    else await factory.requestUpdate(by);
    return send(200, { update: factory.updateStatus() });
  }
  if (head === "settings" && method === "POST") {
    if (body.add_child !== undefined) await factory.addChild(body.add_child ?? {}, by);
    if (body.remove_child !== undefined) await factory.removeChild(String(body.remove_child), by);
    // Policy, check, the worker image and related repositories are
    // factory.json: the change is a commit (202 with the save run). Child
    // factories carry tokens, so they stay in the ledger.
    if (body.reset !== undefined) {
      await factory.resetLocal(String(body.reset), by);
      return send(200, { commit: false, policy: factory.policy, check: factory.check, children: factory.children() });
    }
    // This machine writes state/local.json and does not commit, even when
    // FACTORY_CONFIG makes the repository file read-only.
    if (body.where === "machine") {
      await factory.updateSettings(body, by);
      return send(200, { commit: false, policy: factory.policy, check: factory.check, children: factory.children() });
    }
    if (FILE_SETTINGS.some((key) => body[key] !== undefined)) {
      const run = await factory.updateSettings(body, by);
      return run ? send(202, { run_id: run.run_id }) : send(200, { policy: factory.policy, check: factory.check, children: factory.children() });
    }
    return send(200, { policy: factory.policy, check: factory.check, children: factory.children() });
  }
  // Set a token: only for a factory with none and no FACTORY_TOKEN=off.
  // The answer names the file it is in; the token is only in the log.
  if (head === "token" && method === "POST") {
    if (ctx.config.tokenSource !== "none") throw new HttpError(409, "This factory already has a token, or runs without one because FACTORY_TOKEN=off.");
    return send(200, await ctx.setToken(by));
  }
  if (head === "selfcheck" && method === "POST") {
    const run = await factory.dispatch("selfcheck", {}, { by });
    return send(202, { run_id: run.run_id });
  }
  if (head === "context" && id === "sync" && method === "POST") {
    context.syncAll();
    await ctx.store?.logDispatch?.({ at: new Date().toISOString(), kind: "control", by, note: "synced the related repositories" });
    return send(202, { syncing: context.list().map((entry) => entry.name) });
  }
  if (head === "usage-probe" && method === "POST") {
    if (factory.usage().probing) return send(202, { already: true });
    const run = await factory.checkCapacity(by);
    return send(202, { run_id: run.run_id });
  }
  if (head === "clone" && method === "GET") return send(200, { commits: repo.recentCommits(12), branch: factory.baseBranch });
  // The Ship button; "pull" is its name in pages loaded before it was renamed.
  if (head === "clone" && (id === "ship" || id === "pull") && method === "POST") {
    await factory.queueShip({ by });
    return send(202, { queued: true });
  }
  if (head === "clone" && id === "sync" && method === "POST") {
    // A note for the agent that resolves the conflict, when it stopped on one.
    const run = await factory.retrySync(String(body?.feedback ?? ""), by);
    return send(202, { run_id: run.run_id });
  }

  // The Help page's assistant: a question starts a read-only agent run; the
  // browser polls for its answer (server/factory/assistant.mjs).
  if (head === "assistant" && !id && method === "POST") return send(202, await factory.askAssistant(body, Date.now(), by));
  if (head === "assistant" && id && !sub && method === "GET") return send(200, await factory.assistantAnswer(id));

  // The remote agent worker: try again now, or accept its host key.
  if (head === "worker" && id === "retry" && method === "POST") {
    await factory.retryWorker(by);
    return send(202, { retrying: true });
  }
  if (head === "worker" && id === "trust" && method === "POST") {
    await factory.trustWorkerHost(String(body.fingerprint ?? ""), by);
    return send(202, { trusted: true });
  }

  if (head === "agent-ping" && method === "POST") {
    const run = await factory.dispatch("agent_ping", {}, { by });
    return send(202, { run_id: run.run_id });
  }

  if (head === "schedules") {
    // Adding, changing and removing a schedule is a commit to factory.json:
    // 202 with the save run, or 200 when the file does not change.
    const saved = (run) => (run ? send(202, { run_id: run.run_id }) : send(200, { schedules: factory.schedules() }));
    if (!id && method === "GET") return send(200, { schedules: factory.schedules(), ...factory.scheduleChoices() });
    if (!id && method === "POST") return saved(await factory.createSchedule(body, by));
    if (id && !sub && method === "POST") return saved(await factory.updateSchedule(id, body, by));
    if (id && sub === "delete" && method === "POST") return saved(await factory.deleteSchedule(id, by));
    if (id && sub === "run" && method === "POST") {
      const schedule = factory.schedules().find((entry) => entry.id === id);
      if (!schedule) throw new HttpError(404, `unknown schedule: ${id}`);
      // A Ship schedule is queued like the Ship button: no run yet.
      const run = await factory.runSchedule(schedule, by);
      return send(202, run ? { run_id: run.run_id } : { queued: true });
    }
  }

  return false;
}
