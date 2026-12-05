// Composition root of the control plane: loads config, sets up the factory's
// clone, opens the ledger, starts the workers, serves the UI, and ticks.
// Nothing else in server/ imports this file.

import { existsSync, mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

import { ARCHIVE_EVERY_MS, Factory, SNAPSHOT_MS, STAGES, hungText, startTickGuard } from "./factory/index.mjs";
import { createHandler } from "./http/index.mjs";
import { ACTIVE_STATES, openLedger } from "./boot.mjs";
import { Workers, keepsRuns, runsViaApi } from "./workers/index.mjs";
import {
  ContextRepos, Files, LandedTree, RESTART_EXIT, RemoteRuns, Repo, RunsReader, Skills, announceToken, createToken, legacyNotes, loadBehaviour, loadConfig, makeFlowsToken, readClientSecret, resolveMaxAgents, resolveWorkerImage, takeCrashNote, takeRestartMarker, tokenFile, writeApiFile, writeCrashNote,
} from "./workspace/index.mjs";

function log(message) {
  console.error(`${new Date().toISOString()} factory: ${message}`);
}

// An issue left in an in-flight state with no run on record means the control
// plane died between claiming it and recording the run. It goes back in line.
async function recoverOrphans(store, factory) {
  for (const issue of store.listIssues()) {
    if (!ACTIVE_STATES.includes(issue.state)) continue;
    if (store.state.active.some((entry) => entry.issue === issue.id)) continue;
    const stage = Object.keys(STAGES).find((name) => STAGES[name].during === issue.state);
    await factory.requeueInterrupted(issue, stage, "The factory restarted while this stage was starting. Retry it.");
  }
}

export async function start(env = process.env) {
  const config = loadConfig(env);
  const repo = new Repo(config, log);
  repo.bootstrap();
  // Schema check, snapshot and migrations, before factory.json is read and
  // before any worker starts. A renamed key is committed first, so this start
  // reads it. A workflow migration opens one issue and does not edit the flows.
  // A diff it cannot build does not refuse to start. A newer schema refuses.
  const store = await openLedger({ stateDir: config.stateDir, factoryVersion: config.version, cloneDir: config.cloneDir, home: config.home });
  loadBehaviour(config);
  // The worker image is fixed for this process; a saved change waits for a restart.
  config.workerImage = resolveWorkerImage(config.workerImageSetting, env);
  // So are the agent slots: max_agents, or FACTORY_MAX_CONCURRENT over it.
  const agents = resolveMaxAgents(config.policy, env);
  config.maxConcurrent = agents.max;
  config.maxAgentsFromEnv = agents.fromEnv;
  // The token the workflows call the API with; new at each start.
  config.flowsToken = makeFlowsToken();

  // A restart asked for by `jaiph-factory restart` leaves the commit it
  // shipped to. An ordinary restart leaves no marker and nothing extra.
  const shipped = takeRestartMarker(config.stateDir);
  if (shipped) await store.logDispatch({ at: new Date().toISOString(), kind: "ship", by: "factory", note: `restarted after ship to ${shipped}` });
  // A crash or a hung tick leaves the reason it stopped (workspace/crash.mjs).
  const crash = takeCrashNote(config.stateDir);
  if (crash) {
    log(`started again after ${crash.reason}`);
    await store.logDispatch({ at: new Date().toISOString(), kind: "control", by: "factory", note: `started again after ${crash.reason} (${crash.at})` });
  }
  const workers = new Workers(config, log);
  // A container is never stopped under a run the ledger lists as in flight.
  workers.activeRuns = () => store.state.active;
  const archive = { archiveDir: config.archiveDir, cacheDir: config.archiveCacheDir, log };
  // A remote worker keeps its runs on its host, and a local Docker agent
  // worker inside its container: both are read through the worker's API
  // (workspace/remote-runs.mjs). A remote one's copies go to their own
  // directory; a local container's go into the runs directory, beside the
  // host worker's runs, so spend, the archive and audits see them as before.
  // Host isolation, or FACTORY_WORKER_RUNS=mount: the directory alone.
  const runs = config.workerHost
    ? new RemoteRuns(config.runsDir, archive, { cacheDir: join(config.stateDir, "remote-runs"), workers, viaApi: runsViaApi, log })
    : keepsRuns(workers.agent)
      ? new RemoteRuns(config.runsDir, archive, { cacheDir: config.runsDir, workers, viaApi: runsViaApi, deletes: keepsRuns, log })
      : new RunsReader(config.runsDir, archive);
  const files = new Files(config);
  const skills = new Skills(config);
  const factory = new Factory({ config, store, workers, runs, repo, log });
  factory.bindSecrets();
  const context = new ContextRepos(config, log);
  const landed = new LandedTree(config, log);
  context.landed = landed;
  // The remote worker's mirror of the clone follows a landing and a sync.
  factory.refreshLanded = () => {
    landed.refresh();
    void workers.refreshMirror();
  };
  context.lookup = (id) => factory.siblingLanded(id);
  // A sibling that becomes reachable after start needs a new container: the
  // mount is fixed when the container starts. The first list is published
  // before that, so this does not restart a container that is not up yet.
  context.onMounts = () => {
    if (!workers.agent?.connector.facts.freshOnChange || !workers.agent.running) return;
    const running = store.state.active.filter((entry) => entry.role !== "host").map((entry) => entry.run_id);
    workers.refreshAgent(running).catch((error) => log(`sibling mounts changed; the agent worker stays as it is: ${error.message}`));
  };
  factory.noteRunningCode();
  await landed.refresh();

  // Docker mounts the related repositories' directories, so they must exist
  // first; their checkouts fill in afterwards. Sibling snapshots are resolved
  // here too, so the agent container's read-only mounts include them.
  context.prepare();
  await context.syncSiblings();
  // Docker mounts the run archive read-only; made here, as this user, so a
  // failed first pass cannot leave Docker to create it as root.
  mkdirSync(config.archiveDir, { recursive: true });
  // jaiph serve reads the whole runs directory when it starts, so old runs
  // move to the archive first (server/factory/archive.mjs).
  await factory.archiveRuns();
  // Unwinds what start has already created, including a start that refuses
  // after the workers came up: the snapshot is writable again, and stop
  // waits until each worker process and the children it spawned are gone.
  const unwind = async () => {
    try {
      landed.release();
    } catch {
      // The next start replaces the snapshot.
    }
    try {
      context.release();
    } catch {
      // The next start replaces a sibling copy.
    }
    await workers.stop();
  };
  // A worker that cannot start does not stop the factory: the UI still
  // starts, the status says why no work runs, and the tick tries again.
  await workers.start();
  // Served from the last good or shipped workflows, or from none, the defs
  // are not the clone's: a def missing now, or no defs, is logged, not fatal.
  const degraded = workers.problems().length > 0;
  const defs = (await factory.loadDefs().catch(async (error) => {
    if (degraded) return [];
    await unwind();
    throw new Error(`The ${workers.host.label} started but could not list its defs: ${error.message.split("\n")[0].replace(/[\s:.]*$/, "")}.`);
  })).map((def) => def.name);
  context.syncAll();
  // The archive's cap, off the start path; then both again every day.
  factory.shrinkArchive();
  const archiveTimer = setInterval(() => factory.archiveRuns().then(() => factory.shrinkArchive()), ARCHIVE_EVERY_MS);
  // The list can change from the Resources page while the factory runs.
  const contextTimer = setInterval(() => context.syncAll(), 15 * 60 * 1000);
  factory.onContextChange = () => context.syncAll();
  // The daily release check (not in the demo, nor with update_check: false).
  factory.startReleaseWatch();
  const refuse = (message) => {
    if (!degraded) throw new Error(message);
    log(message);
  };
  for (const problem of workers.problems()) log(problem.kind === "down" ? problem.error : `the ${problem.label} serves ${problem.kind === "shipped" ? "the shipped" : "older"} workflows: ${problem.error.split("\n")[0]}`);
  for (const schedule of config.schedules) {
    if (!defs.includes(schedule.def)) refuse(`schedule "${schedule.id}" names def "${schedule.def}", which factory.jh does not export`);
  }
  for (const note of legacyNotes(config)) log(note);
  await recoverOrphans(store, factory);
  await factory.restoreWrongFix();
  // Settings older factories kept in the ledger move into factory.json once.
  if (factory.hasLegacySettings() && config.settingsWritable) {
    await factory.writeSettings(() => {}, "Move settings from the ledger into factory.json", undefined, "startup")
      .then((run) => log(run ? "moving settings from the ledger into factory.json" : "the ledger's settings were already in factory.json"))
      .catch((error) => log(`could not move settings into factory.json: ${error.message}`));
  }
  await factory.proposeAdaptation();
  if (workers.up("agent") && !store.state.active.some((entry) => entry.def === "selfcheck")) {
    await factory.dispatch("selfcheck", {}, { by: "startup" }).catch((error) => log(`selfcheck: ${error.message}`));
  }

  // Restart: stop as on a signal, then exit with the status that asks the
  // launcher to start the factory again. The caller has already answered.
  let restarting = false;
  const restart = () => {
    if (restarting) return;
    restarting = true;
    factory.shuttingDown = true;
    log("restarting: stopping, then exiting for the launcher to start again");
    setTimeout(() => stop().finally(() => process.exit(RESTART_EXIT)), 200);
    // A stop that hangs too (the same await a hung tick waits on) does not
    // keep the factory from starting again.
    setTimeout(() => process.exit(RESTART_EXIT), 60_000).unref();
  };
  factory.requestRestart = restart;
  const address = () => `http://${config.host === "0.0.0.0" ? "localhost" : config.host}:${config.port}`;
  // Set a token, on a factory that has none and was not told to run without
  // one (the route checks): stored like init's, required from the next
  // request, and its login link printed here. Returns the file, never the token.
  const setToken = async (by = "human") => {
    config.token = createToken(config.stateDir, { replace: true });
    config.tokenSource = "stored";
    await store.logDispatch({ at: new Date().toISOString(), kind: "control", note: "token set; sign in again", by });
    announceToken(config, address(), log);
    return { file: tokenFile(config.stateDir) };
  };

  const vendored = join(config.home, "web", "vendor", "mermaid.min.js");
  const handler = createHandler(
    { config, store, factory, workers, runs, repo, files, skills, context, restart, setToken },
    { webDir: join(config.home, "web"), mermaid: existsSync(vendored) ? vendored : null },
  );
  const server = createServer(handler);
  await new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(config.port, config.host, done);
  });
  config.port = server.address().port;
  // The host worker's flows read the API address and their token from here.
  writeApiFile(config);

  // A child's first merges wait until this returns: the last stored policy
  // applies at once, and a parent that is down does not unblock them.
  await factory.refreshParentPolicy();
  const timer = setInterval(() => factory.tick(), config.tickMs);
  // The first tick runs while start returns; the tick records its own errors.
  void factory.tick();
  // A tick that never ends silences the watchdog too: restart (tick-guard.mjs).
  const stopGuard = startTickGuard(factory, {
    onHung(hung) {
      const reason = hungText(hung);
      log(`${reason}; restarting`);
      writeCrashNote(config.stateDir, reason);
      restart();
    },
  });
  // The agents' read-only copy of the child factories' data.
  const childTimer = setInterval(() => factory.snapshotChildren(), SNAPSHOT_MS);
  void factory.snapshotChildren();

  log(`project "${config.project}" (${config.workspace}), branch ${repo.branch}`);
  log(`clone ${config.cloneDir}; ledger ${store.dir}; runs ${config.runsDir}`);
  if (config.context.length) log(`related repositories (read-only): ${config.context.map((entry) => entry.name).join(", ")}`);
  log(`isolation "${config.isolation}"${config.isolation === "docker" ? ` (worker image ${config.workerImage})` : ""}${workers.remoteInfo() ? `, agents on ${config.workerHost} over ssh (experimental)` : ""}, ${config.schedules.length} schedule(s), risk threshold ${factory.policy.risk_threshold}, auto-land "${factory.policy.auto_land}"${config.demo ? ", DEMO agent" : ""}`);
  if (!factory.check) log("no check command is set; nothing is built until you set one (Settings page)");
  announceToken(config, address(), log);
  if (config.accounts.enabled) {
    log(`accounts are on: people sign in with GitHub. The OAuth app's callback URL is ${config.accounts.publicUrl || address()}/api/auth/github/callback`);
    if (!readClientSecret(config.env, config.stateDir)) log("warning: no GitHub client secret, so nobody can sign in. Set FACTORY_GITHUB_CLIENT_SECRET or put it in the state directory's github-client-secret file");
  }

  const stop = async () => {
    factory.shuttingDown = true;
    // Written before the workers stop: the runs they kill are settled by the next process.
    factory.writeShutdownMarker();
    clearInterval(timer);
    stopGuard();
    clearInterval(contextTimer);
    clearInterval(archiveTimer);
    factory.stopReleaseWatch();
    clearInterval(childTimer);
    server.close();
    server.closeAllConnections?.();
    // Nothing may write to the state directory once stop returns: let a tick
    // in progress finish (at most 10 s), wait for a snapshot being
    // published, and write the search index now rather than on its timer.
    for (let waited = 0; factory.ticking && waited < 10000; waited += 50) await new Promise((done) => setTimeout(done, 50));
    await landed.pending?.catch(() => {});
    store.index?.flush?.();
    await unwind();
  };
  return { config, store, factory, workers, runs, repo, files, skills, context, server, stop, restart };
}
