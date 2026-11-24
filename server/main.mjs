// Composition root of the control plane: loads config, sets up the factory's
// clone, opens the ledger, starts the workers, serves the UI, and ticks.
// Nothing else in server/ imports this file.

import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

import { COMMAND_DEF, Factory, SNAPSHOT_MS, STAGES } from "./factory/index.mjs";
import { createHandler } from "./http/index.mjs";
import { ACTIVE_STATES, Store } from "./ledger/index.mjs";
import { Workers } from "./workers/index.mjs";
import { ContextRepos, Files, RESTART_EXIT, Repo, RunsReader, Skills, loadBehaviour, loadConfig, resolveWorkerImage } from "./workspace/index.mjs";

function log(message) {
  console.error(`${new Date().toISOString()} factory: ${message}`);
}

// An issue left in an in-flight state with no run on record means the control
// plane died between claiming it and recording the run. It goes back in line.
function recoverOrphans(store, factory) {
  for (const issue of store.listIssues()) {
    if (!ACTIVE_STATES.includes(issue.state)) continue;
    if (store.state.active.some((entry) => entry.issue === issue.id)) continue;
    const stage = Object.keys(STAGES).find((name) => STAGES[name].during === issue.state);
    factory.requeueInterrupted(issue, stage, "The factory restarted while this stage was starting. Retry it.");
  }
}

export async function start(env = process.env) {
  const config = loadConfig(env);
  const repo = new Repo(config, log);
  repo.bootstrap();
  loadBehaviour(config);
  // The worker image is fixed for this process; a saved change waits for a restart.
  config.workerImage = resolveWorkerImage(config.workerImageSetting, env);

  const store = new Store(join(config.stateDir, "ledger"));
  const workers = new Workers(config, log);
  const runs = new RunsReader(config.runsDir);
  const files = new Files(config);
  const skills = new Skills(config);
  const factory = new Factory({ config, store, workers, runs, repo, log });
  const context = new ContextRepos(config, log);

  // Docker mounts the related repositories' directories, so they must exist
  // first; their checkouts fill in afterwards.
  context.prepare();
  await workers.start();
  context.syncAll();
  // The list can change from the Resources page while the factory runs.
  const contextTimer = setInterval(() => context.syncAll(), 15 * 60 * 1000);
  factory.onContextChange = () => context.syncAll();
  const defs = (await factory.loadDefs()).map((def) => def.name);
  for (const schedule of config.schedules) {
    if (schedule.command !== undefined) {
      if (!defs.includes(COMMAND_DEF)) throw new Error(`schedule "${schedule.id}" runs a command, which needs the ${COMMAND_DEF} def; factory.jh does not export it`);
    } else if (!defs.includes(schedule.def)) throw new Error(`schedule "${schedule.id}" names def "${schedule.def}", which factory.jh does not export`);
  }
  if (config.connectors.length && !defs.includes("import_issues")) {
    throw new Error("connectors need the import_issues def, which factory.jh does not export");
  }
  recoverOrphans(store, factory);
  // Settings older factories kept in the ledger move into factory.json once.
  if (factory.hasLegacySettings() && config.settingsWritable) {
    await factory.writeSettings(() => {}, "Move settings from the ledger into factory.json")
      .then((run) => log(run ? "moving settings from the ledger into factory.json" : "the ledger's settings were already in factory.json"))
      .catch((error) => log(`could not move settings into factory.json: ${error.message}`));
  }
  factory.proposeAdaptation();
  if (!store.state.active.some((entry) => entry.def === "selfcheck")) {
    await factory.dispatch("selfcheck", {}, { by: "startup" }).catch((error) => log(`selfcheck: ${error.message}`));
  }

  // Restart: stop as on a signal, then exit with the status that asks the
  // launcher to start the factory again. The caller has already answered.
  let restarting = false;
  const restart = () => {
    if (restarting) return;
    restarting = true;
    log("restarting: stopping, then exiting for the launcher to start again");
    setTimeout(() => stop().finally(() => process.exit(RESTART_EXIT)), 200);
  };

  const vendored = join(config.home, "web", "vendor", "mermaid.min.js");
  const handler = createHandler(
    { config, store, factory, workers, runs, repo, files, skills, context, restart },
    { webDir: join(config.home, "web"), mermaid: existsSync(vendored) ? vendored : null },
  );
  const server = createServer(handler);
  await new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(config.port, config.host, done);
  });
  config.port = server.address().port;

  const timer = setInterval(() => factory.tick(), config.tickMs);
  factory.tick();
  // The agents' read-only copy of the child factories' data.
  const childTimer = setInterval(() => factory.snapshotChildren(), SNAPSHOT_MS);
  factory.snapshotChildren();

  log(`project "${config.project}" (${config.workspace}), branch ${repo.branch}`);
  log(`clone ${config.cloneDir}; ledger ${store.dir}; runs ${config.runsDir}`);
  if (config.context.length) log(`related repositories (read-only): ${config.context.map((entry) => entry.name).join(", ")}`);
  log(`isolation "${config.isolation}"${config.isolation === "docker" ? ` (worker image ${config.workerImage})` : ""}, ${config.schedules.length} schedule(s), ${config.connectors.length} connector(s), risk threshold ${factory.policy.risk_threshold}, auto-merge "${factory.policy.auto_merge}"${config.demo ? ", DEMO agent" : ""}`);
  if (!factory.check) log("no check command is set; nothing is built until you set one (Settings page)");
  log(`open http://${config.host === "0.0.0.0" ? "localhost" : config.host}:${config.port}${config.token ? " (token required)" : ""}`);

  const stop = async () => {
    clearInterval(timer);
    clearInterval(contextTimer);
    clearInterval(childTimer);
    server.close();
    server.closeAllConnections?.();
    await workers.stop();
  };
  return { config, store, factory, workers, runs, repo, files, skills, context, server, stop };
}
