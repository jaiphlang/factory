// Routes for the factory as a whole: its status, progress and activity feed,
// the pause switch, the tree of factories, the read-only data of the factories
// below it, settings (child factories among them), schedules, connectors, the
// clone, and the related repositories.

import { join } from "node:path";

import { HttpError } from "../core/errors.mjs";
import { HUMAN_STATES } from "../ledger/index.mjs";
import { issueCard } from "./issues.mjs";

function status({ config, store, factory, workers, runs, repo, context }) {
  const issues = store.listIssues();
  const counts = {};
  for (const issue of issues) counts[issue.state] = (counts[issue.state] ?? 0) + 1;
  return {
    project: config.project,
    version: config.version ?? "",
    paused: factory.paused,
    demo: config.demo,
    auth: Boolean(config.token),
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
    env: store.state.env,
    agent: store.state.agent ?? null,
    policy: factory.policy,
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
      // The issues those commits landed; commits without an issue are left out.
      ahead_issues: aheadIssues(repo, issues),
      needs_sync: repo.needsSync(),
      sync_error: factory.syncProblem(),
      // The open conflict issue resolving it, when the problem is a conflict.
      sync_conflict: factory.syncProblem() ? factory.conflictIssue()?.id ?? "" : "",
      pull: store.state.pull ?? null,
      busy: factory.laneBusy(),
    },
    // The commit each half runs and the clone's newer factory code, or null
    // when the factory does not run from the checkout it works on.
    code: factory.codeStatus(),
    // Defs this code called that the workflows lack, each in one sentence.
    missing_defs: [...factory.missingDefs].map((def) => factory.missingDefNote(def)),
    context: context ? context.list() : [],
    config_file: config.configFile,
    flows: config.flowsRel,
    budget: factory.budget(),
    counts,
    needs_you: issues.filter((issue) => HUMAN_STATES.includes(issue.state)).map(issueCard),
    in_flight: inFlight(store.state.active, issues, runs),
    // Why nothing runs ({ code, text }), or null.
    idle: factory.idleReason(),
    // What the watchdog flags now, for diagnosis (server/factory/watchdog.mjs).
    symptoms: factory.symptoms(),
    // The last time the machine slept, as the watchdog measured it, or null.
    pause: factory.lastPause(),
    last_error: factory.lastError,
    last_error_details: factory.lastErrorDetails ?? "",
    ledger: store.dir,
    drop_folder: join(store.dir, "inbox"),
  };
}

// Running entries with their run key and, for issue runs, the issue title.
export function inFlight(active, issues, runs) {
  return active.map((entry) => {
    const title = entry.issue ? issues.find((issue) => issue.id === entry.issue)?.title : undefined;
    return { ...entry, ...(title ? { title } : {}), key: runs.keyForRunId(entry.run_id) };
  });
}

export function aheadIssues(repo, issues) {
  const shas = repo.aheadCommits();
  return shas.flatMap((sha) => issues.filter((issue) => issue.commit === sha).map((issue) => ({ id: issue.id, title: issue.title })));
}

function activity({ store }) {
  const events = [];
  for (const issue of store.listIssues()) {
    for (const entry of issue.history) {
      events.push({ at: entry.at, issue: issue.id, title: issue.title, by: entry.by, text: entry.note || `${entry.from} → ${entry.to}`, state: entry.to });
    }
  }
  for (const entry of store.dispatches().slice(-200)) {
    if (entry.kind === "control") events.push({ at: entry.at, by: entry.by, text: `factory ${entry.note}` });
    else if (entry.kind === "child") events.push({ at: entry.at, by: entry.by, text: entry.note });
    else if (entry.kind === "watchdog") events.push({ at: entry.at, by: entry.by, text: entry.note, ...(entry.issue ? { issue: entry.issue, title: store.getIssue(entry.issue)?.title } : {}) });
    else if (entry.schedule) events.push({ at: entry.at, by: entry.by ?? "cron", text: `started ${entry.def} (${entry.schedule})`, run_id: entry.run_id });
  }
  return events.sort((a, b) => (a.at < b.at ? 1 : -1)).slice(0, 80);
}

// Settings kept in factory.json.
const FILE_SETTINGS = ["policy", "check", "worker_image", "add_context", "edit_context", "remove_context"];

// A level count from the query string; anything else is left to the default.
const levels = (value) => (value === null || value === "" ? undefined : Number(value));

export async function controlRoutes(ctx, { method, head, id, sub, rest, url, body, send }) {
  const { factory, repo, context } = ctx;
  if (head === "status" && method === "GET") return send(200, status(ctx));
  if (head === "activity" && method === "GET") return send(200, { events: activity(ctx) });

  // The tree of factories, and starting or stopping a direct child.
  if (head === "factories") {
    if (!id && method === "GET") {
      const { searchParams } = url;
      return send(200, await factory.factoryTree({ down: levels(searchParams.get("down")), up: levels(searchParams.get("up")) }));
    }
    if (id && (sub === "start" || sub === "stop") && method === "POST") {
      const child = await (sub === "start" ? factory.startChild(id) : factory.stopChild(id));
      return send(200, { child });
    }
  }
  // What this factory is doing, and the data of the factories below it:
  // read-only, so anything but GET is refused.
  if (head === "progress" && method === "GET") return send(200, factory.ownProgress());
  if (head === "children") {
    if (method !== "GET") throw new HttpError(405, "child factory data is read-only");
    if (!id) return send(200, await factory.descendants());
    return send(200, await factory.readChild([id, sub, ...rest].filter((part) => part !== undefined)));
  }
  if (head === "pause" && method === "POST") {
    factory.setPaused(body.paused);
    return send(200, { paused: factory.paused });
  }
  if (head === "restart" && method === "POST") {
    await factory.prepareRestart();
    send(202, { restarting: true });
    ctx.restart();
    return true;
  }
  if (head === "settings" && method === "POST") {
    if (body.add_child !== undefined) factory.addChild(body.add_child ?? {});
    if (body.remove_child !== undefined) factory.removeChild(String(body.remove_child));
    // Policy, check, the worker image and related repositories are
    // factory.json: the change is a commit (202 with the save run). Child
    // factories carry tokens, so they stay in the ledger.
    if (FILE_SETTINGS.some((key) => body[key] !== undefined)) {
      const run = await factory.updateSettings(body);
      return run ? send(202, { run_id: run.run_id }) : send(200, { policy: factory.policy, check: factory.check, children: factory.children() });
    }
    return send(200, { policy: factory.policy, check: factory.check, children: factory.children() });
  }
  if (head === "selfcheck" && method === "POST") {
    const run = await factory.dispatch("selfcheck", {}, { by: "human" });
    return send(202, { run_id: run.run_id });
  }
  if (head === "context" && id === "sync" && method === "POST") {
    context.syncAll();
    return send(202, { syncing: context.list().map((entry) => entry.name) });
  }
  if (head === "usage-probe" && method === "POST") {
    if (factory.usage().probing) return send(202, { already: true });
    const run = await factory.checkCapacity();
    return send(202, { run_id: run.run_id });
  }
  if (head === "clone" && method === "GET") return send(200, { commits: repo.recentCommits(12), branch: factory.baseBranch });
  if (head === "clone" && id === "pull" && method === "POST") {
    factory.pullIntoWorkspace();
    return send(202, { queued: true });
  }
  if (head === "clone" && id === "update" && method === "POST") {
    factory.pullAndRestart();
    return send(202, { queued: true });
  }
  if (head === "clone" && id === "sync" && method === "POST") {
    const run = await factory.retrySync();
    return send(202, { run_id: run.run_id });
  }

  // The Help page's assistant: a question starts a read-only agent run; the
  // browser polls for its answer (server/factory/assistant.mjs).
  if (head === "assistant" && !id && method === "POST") return send(202, await factory.askAssistant(body));
  if (head === "assistant" && id && !sub && method === "GET") return send(200, await factory.assistantAnswer(id));

  if (head === "agent-ping" && method === "POST") {
    const run = await factory.dispatch("agent_ping", {}, { by: "human" });
    return send(202, { run_id: run.run_id });
  }

  if (head === "schedules") {
    // Adding, changing and removing a schedule is a commit to factory.json:
    // 202 with the save run, or 200 when the file does not change.
    const saved = (run) => (run ? send(202, { run_id: run.run_id }) : send(200, { schedules: factory.schedules() }));
    if (!id && method === "GET") return send(200, { schedules: factory.schedules(), ...factory.scheduleChoices() });
    if (!id && method === "POST") return saved(await factory.createSchedule(body));
    if (id && !sub && method === "POST") return saved(await factory.updateSchedule(id, body));
    if (id && sub === "delete" && method === "POST") return saved(await factory.deleteSchedule(id));
    if (id && sub === "run" && method === "POST") {
      const schedule = factory.schedules().find((entry) => entry.id === id);
      if (!schedule) throw new HttpError(404, `unknown schedule: ${id}`);
      const run = await factory.runSchedule(schedule, "human");
      return send(202, { run_id: run.run_id });
    }
  }

  if (head === "connectors") {
    if (!id && method === "GET") return send(200, { connectors: factory.connectors() });
    if (id && !sub && method === "POST") {
      factory.updateConnector(id, body);
      return send(200, { connectors: factory.connectors() });
    }
    if (id && sub === "run" && method === "POST") {
      const connector = factory.connectors().find((entry) => entry.id === id);
      if (!connector) throw new HttpError(404, `unknown connector: ${id}`);
      const run = await factory.runConnector(connector, "human");
      return send(202, { run_id: run.run_id });
    }
  }
  return false;
}
