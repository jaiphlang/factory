// Control plane entry point: loads config, sets up the factory's clone,
// opens the ledger, starts the workers, serves the UI, and ticks.

import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

import { loadBehaviour, loadConfig } from "./config.mjs";
import { Extensions } from "./extensions.mjs";
import { Factory } from "./factory.mjs";
import { Files } from "./files.mjs";
import { createHandler } from "./http.mjs";
import { Repo } from "./repo.mjs";
import { RunsReader } from "./runs.mjs";
import { ACTIVE_STATES, Store } from "./store.mjs";
import { Workers } from "./worker.mjs";

function log(message) {
  console.error(`${new Date().toISOString()} factory: ${message}`);
}

function findMermaid(home) {
  const file = join(home, "web", "vendor", "mermaid.min.js");
  return existsSync(file) ? file : null;
}

// A task left in an in-flight state with no run on record means the control
// plane died between claiming it and recording the run. Park it for a human.
function recoverOrphans(store, factory) {
  for (const task of store.listTasks()) {
    if (!ACTIVE_STATES.includes(task.state)) continue;
    if (store.meta.active.some((entry) => entry.task === task.id)) continue;
    const stage = { triaging: "triage", building: "build", merging: "merge", landing: "land" }[task.state];
    factory.failTask(task, stage, "The factory restarted while this stage was starting. Retry it.");
  }
}

export async function start(env = process.env) {
  const config = loadConfig(env);
  const repo = new Repo(config, log);
  repo.bootstrap();
  loadBehaviour(config);

  const store = new Store(join(config.stateDir, "ledger"));
  const workers = new Workers(config, log);
  const runs = new RunsReader(config.runsDir);
  const files = new Files(config);
  const extensions = new Extensions(config);
  const factory = new Factory({ config, store, workers, runs, repo, extensions, log });
  // Every agent step loads its tool list from a file; write them before
  // any agent can start.
  for (const warning of extensions.writeStepConfigs()) log(`tool ${warning}`);

  await workers.start();
  const defs = (await workers.host.defs()).map((def) => def.name);
  for (const schedule of config.schedules) {
    if (!defs.includes(schedule.def)) throw new Error(`schedule "${schedule.id}" names def "${schedule.def}", which factory.jh does not export`);
  }
  for (const connector of factory.connectors()) {
    if (!defs.includes("import_issues")) throw new Error(`connector "${connector.id}" needs the import_issues def, which factory.jh does not export`);
  }
  recoverOrphans(store, factory);
  factory.proposeAdaptation();
  if (!store.meta.active.some((entry) => entry.def === "selfcheck")) {
    await factory.dispatch("selfcheck", {}, { by: "startup" }).catch((error) => log(`selfcheck: ${error.message}`));
  }

  const handler = createHandler({
    config,
    store,
    factory,
    workers,
    runs,
    repo,
    files,
    extensions,
    webDir: join(config.home, "web"),
    vendor: { mermaid: findMermaid(config.home) },
  });
  const server = createServer(handler);
  await new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(config.port, config.host, done);
  });
  config.port = server.address().port;

  const timer = setInterval(() => factory.tick(), config.tickMs);
  factory.tick();

  log(`project "${config.project}" (${config.workspace}), branch ${repo.branch}`);
  log(`clone ${config.cloneDir}; config ${config.configFile}; runs ${config.runsDir}`);
  log(`isolation "${config.isolation}", ${config.schedules.length} schedule(s), ${config.connectors.length} connector(s), plan approval "${factory.policy.plan_approval}", auto-merge "${factory.policy.auto_merge}"${config.demo ? ", DEMO agent" : ""}`);
  if (!factory.check) log("no check command is set; nothing is built until you set one (Floor page, Settings)");
  log(`open http://${config.host === "0.0.0.0" ? "localhost" : config.host}:${config.port}${config.token ? " (token required)" : ""}`);

  const stop = async () => {
    clearInterval(timer);
    server.close();
    server.closeAllConnections?.();
    await workers.stop();
  };
  return { config, store, factory, workers, runs, repo, files, extensions, server, stop };
}
