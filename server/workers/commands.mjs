// The command lines that start a `jaiph serve` worker: a local process, or
// the agent container. `root` is the directory that holds the workflows
// directory (config.flowsRel): the clone, or a read-only checkout of the last
// commit whose workflows loaded (fallback.mjs). The workspace is always the
// clone, so the defs read and write the clone either way.

import { randomBytes } from "node:crypto";
import { lstatSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";

import { apiFile } from "../core/api-file.mjs";
import { applyShipGrants, heldEnvNames, shipRunsDir } from "../core/ship-env.mjs";
import { SEED_LABEL, SEED_WAIT, abandonStart, contextEntries, imageReady, labelArgs, noteFailure, seedKey, seedLater } from "./containers.mjs";
import { declaredEnv, grantArgs, grantedKeys, missingGrants } from "./grants.mjs";

export { abandonStart, imageReady, noteFailure };
export const AGENT_SECRETS = ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "CURSOR_API_KEY", "OPENAI_API_KEY"];

// Where a container that keeps its own runs writes them (keepsRuns). A
// tmpfs: gone with the container, after the factory has copied each run.
export const PRIVATE_RUNS = "/jaiph-runs";

// A local Docker agent worker keeps its runs inside its container; the
// factory reads them through the worker's API, as it does a remote one's
// (workspace/remote-runs.mjs). FACTORY_WORKER_RUNS=mount shares the runs
// directory instead, as before. An agent worker's connector says so in its
// facts (connector.mjs); a worker made without one works it out here.
export function keepsRuns(worker) {
  const facts = worker?.connector?.facts;
  if (facts) return facts.keepsRuns;
  return worker?.role === "agent" && !worker.remote && worker.config?.isolation === "docker" && worker.config?.workerRuns === "api";
}

// Whether the factory reads this worker's runs through its API.
export function runsViaApi(worker) {
  const facts = worker?.connector?.facts;
  if (facts) return !facts.sharesRunsDirectory;
  return Boolean(worker?.remote) || keepsRuns(worker);
}

function freePort() {
  return new Promise((done, fail) => {
    const probe = createServer();
    probe.once("error", fail);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });
}

// The worker does not receive this factory's token, a child factory's, or the parent's.
// A token_env value is stripped here. A token added in Settings is not in
// the environment at all; it stays in the ledger.
function workerEnv(config, extra = {}, retain = []) {
  const env = { ...config.env, ...extra };
  delete env.FACTORY_TOKEN;
  // What a worker starts is not supervised by our launcher.
  delete env.FACTORY_SUPERVISED;
  for (const child of [...(config.children ?? []), config.parent].filter(Boolean)) if (child.token_env) delete env[child.token_env];
  // ship_env and schedule env values stay off every worker except the one that forwards them.
  for (const key of heldEnvNames(config)) if (!retain.includes(key)) delete env[key];
  return env;
}

// jaiph retries a prompt whose backend failed on a schedule that ends at
// 30 minutes and 2 hours, so an agent that hit its usage limit slept for
// hours. Retry briefly for a network blip, then fail: the factory puts a
// run stopped by a usage limit back in line, and the workflows pick an
// agent with capacity.
export const PROMPT_RETRY_DELAYS = "15000,60000";

// Stage files choose their agent per step: Jaiph applies agent.backend and
// the agent flags from an imported module's config only with these set.
// docker/worker-entrypoint.sh sets the same three in the agent container.
export const IMPORT_UNLOCK = {
  JAIPH_AGENT_BACKEND_IMPORT_UNLOCK: "1",
  JAIPH_AGENT_CLAUDE_FLAGS_IMPORT_UNLOCK: "1",
  JAIPH_AGENT_CURSOR_FLAGS_IMPORT_UNLOCK: "1",
};

// `flows` overrides the workflows directory: the shipped workflows, which
// a worker serves as its last resort (worker.mjs), live in this installation.
export function localCommand(worker, root, flows = join(root, worker.config.flowsRel)) {
  const { config } = worker;
  const grants = worker.shipGrants ?? null;
  // ship_env names never reach a worker that runs agents. A ship run retains
  // only the names it was granted. Other agent credentials stay.
  const listed = new Set(heldEnvNames(config));
  const retain = [...Object.keys(grants ?? {}), ...(worker.role === "host" ? [] : AGENT_SECRETS.filter((key) => !listed.has(key)))];
  const [command, ...prefix] = config.jaiph;
  const env = workerEnv(config, {
    JAIPH_SERVE_TOKEN: worker.token,
    JAIPH_RUNS_DIR: grants ? shipRunsDir(config.stateDir) : config.runsDir,
    JAIPH_SERVE_MAX_CONCURRENT: String(config.maxConcurrent),
    JAIPH_SERVE_EXPOSE_DOCS: "false",
    JAIPH_PROMPT_RETRY_DELAYS: PROMPT_RETRY_DELAYS,
    ...IMPORT_UNLOCK,
  }, retain);
  if (grants) for (const [key, value] of Object.entries(grants)) env[key] = value ?? "";
  // Agent credentials stay off the host worker: it only runs scripts.
  if (worker.role === "host") for (const key of AGENT_SECRETS) if (!grants || !(key in grants)) delete env[key];
  if (config.demo && worker.role === "all") {
    // The cursor backend's custom-command mode pipes each prompt to a
    // program and reads its answer: a deterministic stand-in agent.
    env.JAIPH_AGENT_BACKEND = "cursor";
    env.JAIPH_AGENT_COMMAND = join(config.home, "demo", "fake-agent");
  }
  const args = [
    ...prefix,
    "serve",
    "--host", "127.0.0.1",
    "--port", "0",
    "--workspace", config.cloneDir,
    ...grantArgs({
      FACTORY_SCRATCH: config.scratchDir,
      FACTORY_JAIPH: config.jaiph.join(" "),
      FACTORY_CONTRACT: config.contractFile,
      FACTORY_USAGE_CMD: config.usageCommand,
      FACTORY_CURSOR_CMD: config.cursorCommand,
      CLAUDE_CODE_OAUTH_TOKEN: env.CLAUDE_CODE_OAUTH_TOKEN ? null : "",
      FACTORY_CHAOS_CMD: config.chaosCommand,
      // The API address and the workflows' token, for flows on the host
      // worker (server/core/api-file.mjs); never where agents run alone.
      FACTORY_API: worker.role === "agent" || !config.stateDir ? "" : apiFile(config.stateDir),
    }),
  ];
  // Keys newer workflows declare that this installation does not grant yet.
  for (const key of missingGrants(flows, grantedKeys(args))) args.push("--env", `${key}=`);
  applyShipGrants(args, grants);
  args.push(join(flows, "factory.jh"));
  return { command, args, env, cwd: config.cloneDir };
}

// Bind mounts for declared sibling snapshots. A path that could break the
// docker -v syntax, or drop the :ro flag, is skipped rather than mounted.
export function siblingMountArgs(mounts) {
  const args = [];
  for (const mount of mounts ?? []) {
    const name = String(mount?.name ?? "");
    const path = String(mount?.path ?? "");
    if (!/^[a-z0-9][a-z0-9_-]{0,40}$/.test(name)) continue;
    if (!path.startsWith("/") || /[:\n,]/.test(path)) continue;
    args.push("-v", `${path}:/context/${name}:ro`);
  }
  return args;
}

// The improvement audit reads these and nothing else from the ledger.
// state.json holds child-factory admin tokens in plaintext; patches and the
// rest of the ledger stay on the host. A missing path is skipped (the digest
// tolerates that). A symlink is skipped so it cannot point at state.json.
// Docker would otherwise create a directory in place of a missing file.
const LEDGER_VIEW = [
  ["history.csv", "file", "/ledger/history.csv:ro"],
  ["runs.csv", "file", "/ledger/runs.csv:ro"],
  ["issues", "dir", "/ledger/issues:ro"],
];

export function ledgerView(stateDir) {
  const ledger = join(stateDir, "ledger");
  const args = [];
  for (const [name, kind, dest] of LEDGER_VIEW) {
    const source = join(ledger, name);
    let stat;
    try {
      stat = lstatSync(source);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink()) continue;
    if (kind === "dir" ? !stat.isDirectory() : !stat.isFile()) continue;
    args.push("-v", `${source}:${dest}`);
  }
  return args;
}

export async function dockerCommand(worker, root) {
  const { config } = worker;
  worker.port = await freePort();
  worker.container = `jaiph-factory-${randomBytes(4).toString("hex")}`;
  const listed = new Set(heldEnvNames(config));
  const env = workerEnv(config, { JAIPH_SERVE_TOKEN: worker.token }, AGENT_SECRETS.filter((key) => !listed.has(key)));
  const pass = ["JAIPH_SERVE_TOKEN"];
  for (const key of [...AGENT_SECRETS, "JAIPH_AGENT_MODEL"]) if (env[key]) pass.push(key);
  const uid = typeof process.getuid === "function" ? `${process.getuid()}:${process.getgid()}` : "10001:10001";
  // The last good workflows are mounted beside the clone, read-only too.
  const lastGood = root !== config.cloneDir;
  // A worker on this machine is seeded (seed.mjs); one on an ssh host mounts.
  const local = !worker.remote;
  const context = local ? contextEntries(config) : [];
  const key = local ? seedKey(config, context) : "";
  const args = [
    // A missing image fails the start; it is never pulled in its place.
    "run", "--rm", "--init", "--pull", "never",
    "--name", worker.container,
    // Which factory and process own it, so a later start stops it (containers.mjs).
    ...labelArgs(config),
    ...(local ? ["--label", `${SEED_LABEL}=${key}`] : []),
    "--read-only",
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
    "--pids-limit", "4096",
    ...(config.workerMemory ? ["--memory", config.workerMemory] : []),
    "--user", uid,
    // Several agents' test suites share this /tmp (and HOME lives under it);
    // 2g filled up and made their tests fail with ENOSPC. A tmpfs only uses
    // memory for what is written.
    "--tmpfs", "/tmp:exec,mode=1777,size=8g",
    // Handoff files are put in before a run (inputs.mjs), not bind-mounted,
    // so a hung file share cannot freeze the factory. Root writes the tmpfs;
    // the agent user can only read. /handoff is where workflows already look.
    // /inputs is exec: the seeded entrypoint and the demo agent run from it.
    "--tmpfs", "/inputs:exec,mode=755,size=1g",
    "--tmpfs", "/handoff:mode=755,size=1g",
    "-p", `127.0.0.1:${worker.port}:5247`,
    // The clone (and the last good workflows) at /repo and /last-good,
    // read-only to agents. A local container is seeded with them after it
    // starts, on its own volumes (seed.mjs): volume-nocopy, so each starts
    // empty and owned by root, which writes it without CAP_DAC_OVERRIDE (the
    // image's /repo belongs to its own user). A container on an ssh host
    // still mounts them, from the host's mirror (remote-home.mjs rewrites).
    ...(local
      ? ["--mount", "type=volume,dst=/repo,volume-nocopy", ...(lastGood ? ["--mount", "type=volume,dst=/last-good,volume-nocopy"] : [])]
      : ["-v", `${config.cloneDir}:/repo:ro`, ...(lastGood ? ["-v", `${root}:/last-good:ro`] : [])]),
    // Scratch clones: the container's own volume, made writable for agents
    // by the seed. The factory never reads it from here: partial work comes
    // out through the connector (partialWork). On an ssh host, mounted.
    ...(local ? ["--mount", "type=volume,dst=/scratch,volume-nocopy"] : ["-v", `${config.scratchDir}:/scratch`]),
    // Runs: the container keeps its own at /jaiph-runs and the factory reads
    // them through the worker's API (workspace/remote-runs.mjs). The
    // factory's runs directory, which holds the copies, is read-only at
    // /runs, for audits that read recent runs. With FACTORY_WORKER_RUNS=mount
    // (and on a remote host) the runs directory is shared read-write.
    ...(keepsRuns(worker)
      ? ["--tmpfs", `${PRIVATE_RUNS}:mode=1777,size=4g`, "-e", `JAIPH_RUNS_DIR=${PRIVATE_RUNS}`, ...(local ? [] : ["-v", `${config.runsDir}:/runs:ro`])]
      : ["-v", `${config.runsDir}:/runs`]),
    // Related repositories (and declared siblings' landed snapshots, never a
    // live clone): seeded into a local container at /context/<name>, a
    // fresh container when one moves. The run archive and the ledger view are
    // not in a local container at all: the improvement audit gets its digest
    // in the handoff files (factory/improvement-digest.mjs). On an ssh host,
    // all of them are still mounted read-only.
    ...(local ? ["--mount", "type=volume,dst=/context,volume-nocopy"] : [
      "-v", `${config.contextDir}:/context:ro`,
      ...siblingMountArgs(config.siblingMounts),
      "-v", `${config.archiveDir}:/archive:ro`,
      ...ledgerView(config.stateDir),
    ]),
    // The factory's own files (entrypoint, contract, the audit digest, the
    // test selector, the demo agent): seeded into a local container at
    // /inputs/factory (seed.mjs); mounted from this installation on an ssh
    // host, whose paths match this machine's.
    ...(local ? [] : [
      // The digest the audit's pre-pass runs, beside the contract it is found from.
      "-v", `${join(config.home, "server", "factory", "improvement-digest.mjs")}:/opt/factory/server/factory/improvement-digest.mjs:ro`,
      "-v", `${join(config.home, "server", "factory", "improvement-journals.mjs")}:/opt/factory/server/factory/improvement-journals.mjs:ro`,
      "-v", `${join(config.home, "server", "core", "redact.mjs")}:/opt/factory/server/core/redact.mjs:ro`,
      "-v", `${join(config.home, "server", "core", "csv.mjs")}:/opt/factory/server/core/csv.mjs:ro`,
      // The factory's own files come from this installation; the image holds
      // only the toolchain, so a new grant or contract needs no rebuild.
      "-v", `${join(config.home, "docker", "worker-entrypoint.sh")}:/opt/factory/worker-entrypoint.sh:ro`,
      "-v", `${join(config.home, "contract.json")}:/opt/factory/contract.json:ro`,
      // Beside the contract, where Build's verify finds it (flows/build.jh).
      // The selector has to be mounted or a Docker build cannot see it and
      // runs no tests.
      "-v", `${join(config.home, "server", "workspace", "affected-tests.mjs")}:/opt/factory/server/workspace/affected-tests.mjs:ro`,
      "-v", `${join(config.home, "demo")}:/opt/factory/demo:ro`,
    ]),
    ...pass.flatMap((key) => ["-e", key]),
    "-e", `JAIPH_SERVE_MAX_CONCURRENT=${config.maxConcurrent}`,
    "-e", `JAIPH_PROMPT_RETRY_DELAYS=${PROMPT_RETRY_DELAYS}`,
    "-e", `FACTORY_ENTRY=${lastGood ? "/last-good" : "/repo"}/${config.flowsRel}/factory.jh`,
    "-e", `FACTORY_USAGE_CMD=${config.demo ? "" : config.usageCommand}`,
    "-e", `FACTORY_DECLARED_ENV=${declaredEnv(join(root, config.flowsRel)).join(" ")}`,
    ...(config.demo ? ["-e", "FACTORY_DEMO=1"] : []),
    // A local container waits for its seed, then runs the seeded entrypoint.
    ...(local ? ["--entrypoint", "/bin/sh"] : []),
    config.workerImage,
    ...(local ? ["-c", SEED_WAIT, "seed-wait"] : []),
  ];
  if (local) seedLater(worker, root, key, context);
  return { command: "docker", args, env, cwd: config.stateDir };
}
