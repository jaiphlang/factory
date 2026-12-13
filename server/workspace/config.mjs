// Paths and secrets come from the environment. Behaviour is factory.json with state/local.json on top (local.mjs). See docs/configuration.md.

import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parseCron, zoneField } from "../core/cron.mjs";
import { validateContext } from "./context.mjs";
import { RETENTION_DEFAULTS, adoptPolicyKeys, heldEnvNames, installShipEnv, migratePolicy, policyKeyNote, validateEnvNames, validateRetention, writeShipEnvNames } from "./retention.mjs";
import { announceToken, createToken, readToken, resolveToken, tokenFile } from "./token.mjs";
import { assertKnown, looseLanding, mergeFactory, normalizeAccounts, overlayKeys, readLocal, writeLocalFile } from "./local.mjs";

export { assertKnown, looseLanding, mergeFactory, overlayKeys, readLocal, writeLocalFile };
export { announceToken, createToken, readToken, tokenFile, validateRetention, adoptPolicyKeys, migratePolicy };

export const FACTORY_HOME = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
// The factory's own version, from its package.json, read once when this module loads; "" when unreadable.
export const FACTORY_VERSION = readVersion();
function readVersion() {
  try {
    return String(JSON.parse(readFileSync(join(FACTORY_HOME, "package.json"), "utf8")).version ?? "");
  } catch {
    return "";
  }
}

export const AUTO_LAND = ["low", "off"];
export const ISOLATION = ["host", "docker"];
export const DEFAULT_WORKER_IMAGE = "jaiph-factory/worker:latest";

const DEFAULTS = {
  project: "",
  base_branch: "",
  check: "",
  docs_paths: "README.md docs/",
  policy: {
    min_safety: 8,
    auto_land: "low",
    auto_land_max_lines: 200,
    sensitive_paths: [],
    usage_gate: true,
    // Agent runs at once, shared by every stage (FACTORY_MAX_CONCURRENT over it).
    max_agents: 4,
    max_parallel_builds: 1,
    check_batch: 5, // Approved patches Integrate takes together; 1 integrates each alone (integrate.mjs).
    max_runs_per_day: 256,
    max_review_fixes: 2,
    min_confidence: 7,
    min_quality: 7,
    rebuild_below_quality: 5,
    stall_minutes: 60,
    pause_grace_minutes: 5,
  },
  schedules: [],
  ...RETENTION_DEFAULTS,
};

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`cannot read factory config ${path}: ${error.message}`);
  }
}

function oneOf(value, allowed, label) {
  if (!allowed.includes(value)) throw new Error(`${label} must be one of ${allowed.join(", ")}; got "${value}"`);
  return value;
}

// The policy keys factory.json has; anything else is left over and dropped.
export const POLICY_KEYS = () => Object.keys(DEFAULTS.policy);

export function validatePolicy(policy) {
  if (!Number.isInteger(policy.min_safety) || policy.min_safety < 1 || policy.min_safety > 11) {
    throw new Error("policy.min_safety must be a whole number from 1 to 11 (11: every plan and patch waits for you)");
  }
  oneOf(policy.auto_land, AUTO_LAND, "policy.auto_land");
  for (const key of ["max_agents", "max_parallel_builds", "check_batch", "max_runs_per_day", "auto_land_max_lines", "stall_minutes"]) {
    if (!Number.isInteger(policy[key]) || policy[key] < 1) {
      throw new Error(`policy.${key} must be a positive integer`);
    }
  }
  for (const key of ["max_review_fixes", "pause_grace_minutes"]) {
    if (!Number.isInteger(policy[key]) || policy[key] < 0) {
      throw new Error(`policy.${key} must be zero or a positive integer`);
    }
  }
  for (const key of ["min_confidence", "min_quality", "rebuild_below_quality"]) {
    if (!Number.isInteger(policy[key]) || policy[key] < 0 || policy[key] > 10) {
      throw new Error(`policy.${key} must be a whole number from 0 to 10`);
    }
  }
  if (policy.rebuild_below_quality > policy.min_quality) {
    throw new Error(`policy.rebuild_below_quality (${policy.rebuild_below_quality}) must not be above policy.min_quality (${policy.min_quality}): a patch rebuilt for its quality would otherwise pass it`);
  }
  if (typeof policy.usage_gate !== "boolean") throw new Error("policy.usage_gate must be true or false");
  if (!Array.isArray(policy.sensitive_paths) || policy.sensitive_paths.some((entry) => typeof entry !== "string")) {
    throw new Error("policy.sensitive_paths must be a list of path prefixes");
  }
  return policy;
}

// A schedule runs one exported def of the served workflows on its cron (in
// its timezone, else local time), with `args`, on its worker: "agent" (the
// default, where agents run) or "host" (no agent credential; the API address,
// and the `env` names only its runs receive). The factory names no schedule
// def (docs/schedules.md). The def is checked against the workflows when they
// load (main.mjs) and when the API changes a schedule.
const SCHEDULE_WORKERS = ["agent", "host"];
function validateSchedule(schedule) {
  if (!schedule || typeof schedule !== "object" || Array.isArray(schedule)) throw new Error("a schedule is an object with id, cron and def");
  if (!/^[a-z0-9][a-z0-9_-]{0,40}$/.test(schedule.id ?? "")) {
    throw new Error(`schedule id must be lowercase letters, digits, "-" or "_": "${schedule.id}"`);
  }
  const { id, def, args, worker, env } = schedule;
  try {
    parseCron(schedule.cron);
  } catch (error) {
    throw new Error(`schedule "${id}" cron: ${error.message}`);
  }
  if (schedule.title !== undefined && typeof schedule.title !== "string") throw new Error(`schedule "${id}" title must be text`);
  if (def === undefined) throw new Error(`schedule "${id}" needs def, the def of factory.jh it runs`);
  if (typeof def !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(def)) throw new Error(`schedule "${id}" def must be the name of a def in factory.jh: "${def}"`);
  if (args !== undefined && (!args || typeof args !== "object" || Array.isArray(args))) throw new Error(`schedule "${id}" args must be an object`);
  if (worker !== undefined && !SCHEDULE_WORKERS.includes(worker)) throw new Error(`schedule "${id}" worker must be "agent" or "host", got: ${JSON.stringify(worker)}`);
  const names = validateEnvNames(env, `schedule "${id}" env`);
  if (names.length && worker !== "host") throw new Error(`schedule "${id}" lists env, which only a "worker": "host" schedule may`);
  return {
    id,
    title: schedule.title || id,
    def,
    args: args ?? {},
    ...(worker === "host" ? { worker } : {}),
    ...(names.length ? { env: names } : {}),
    cron: schedule.cron, ...zoneField(schedule.timezone, `schedule "${id}" timezone: `),
    enabled: schedule.enabled !== false,
  };
}

// A child factory this one can delegate issues to. factory.json may name the
// token's environment variable, never the token itself: that file is in the
// clone mounted into the agent container. `allowToken` is only for a child
// added in Settings, whose token is stored in the ledger.
export function validateChild(child, { allowToken = false, label = "" } = {}) {
  if (!child || typeof child !== "object") throw new Error("a child is an object with id and url");
  if (!/^[a-z0-9][a-z0-9_-]{0,40}$/.test(child.id ?? "")) {
    throw new Error(`child id must be lowercase letters, digits, "-" or "_": "${child.id}"`);
  }
  const name = label || `child "${child.id}"`;
  let url;
  try {
    url = new URL(String(child.url ?? ""));
  } catch {
    throw new Error(`${name} url must be an http or https address`);
  }
  if (!["http:", "https:"].includes(url.protocol)) throw new Error(`${name} url must be an http or https address`);
  if (url.username || url.password) throw new Error(`${name} url must not hold credentials; set a token`);
  if (child.token_env !== undefined && child.token_env !== "" && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(String(child.token_env))) {
    throw new Error(`${name} token_env must be the name of an environment variable`);
  }
  if (child.token !== undefined && typeof child.token !== "string") throw new Error(`${name} token must be a string`);
  const token = child.token ?? "";
  if (token && !allowToken) {
    throw new Error(`${name} cannot store its token in factory.json; that file is in the clone the agent reads. Use token_env, or add the child in Settings`);
  }
  return { id: child.id, url: url.href.replace(/\/+$/, ""), token_env: String(child.token_env ?? ""), token: allowToken ? token : "" };
}

export function validateChildren(list, options) {
  if (!Array.isArray(list)) throw new Error("children must be a list");
  const children = list.map((child) => validateChild(child, options));
  if (new Set(children.map((child) => child.id)).size !== children.length) throw new Error("child ids must be unique");
  return children;
}

// The worker image a Docker factory runs agents in: factory.json's
// "worker_image" (set in Settings), else FACTORY_WORKER_IMAGE, else the image
// the launcher builds. Resolved once at start; a change waits for a restart.
// The reference ends up as an argument to `docker run`, so it is a single
// word of the characters image names use, and cannot start with "-".
const IMAGE_REFERENCE = /^[A-Za-z0-9][A-Za-z0-9._\/:@-]{0,254}$/;

export function validateWorkerImage(value) {
  if (typeof value !== "string" || !IMAGE_REFERENCE.test(value)) {
    throw new Error("worker_image must be one image reference like registry/name:tag, with no spaces or shell characters");
  }
  return value;
}

export function resolveWorkerImage(saved, env = {}) {
  return saved || env.FACTORY_WORKER_IMAGE || DEFAULT_WORKER_IMAGE;
}

// Agent runs at once: FACTORY_MAX_CONCURRENT, else policy.max_agents; read at start.
export function resolveMaxAgents(policy, env = {}) {
  const value = env.FACTORY_MAX_CONCURRENT;
  if (value === undefined || value === "") return { max: policy.max_agents, fromEnv: false };
  const max = Number(value);
  if (!Number.isInteger(max) || max < 1) throw new Error(`FACTORY_MAX_CONCURRENT must be a positive integer; got "${value}"`);
  return { max, fromEnv: true };
}

// Saved worker_image or worker_host for the launcher, read before the clone opens.
// "" when the file is missing or cannot be read.
export function savedWorkerImage(env, key = "worker_image") {
  try {
    const config = loadConfig(env);
    const inClone = join(config.cloneDir, ".jaiph", "factory", "factory.json");
    const file = env.FACTORY_CONFIG
      ? resolve(env.FACTORY_CONFIG)
      : existsSync(inClone) ? inClone : join(config.workspace, ".jaiph", "factory", "factory.json");
    const local = readLocal(join(config.stateDir, "local.json"));
    const value = mergeFactory(readJson(file), local)[key];
    return !value ? "" : key === "worker_image" ? validateWorkerImage(value) : String(value);
  } catch {
    return "";
  }
}

// The factory this one is a child of, for the Factories tab: only read, to
// show the tree above this factory. Same rules as a child; no token in the file.
export function validateParent(parent) {
  if (parent === undefined || parent === null) return null;
  if (typeof parent !== "object" || Array.isArray(parent)) throw new Error("parent is an object with url and token_env");
  const { id: _id, ...valid } = validateChild({ ...parent, id: "parent" }, { label: "parent" });
  return valid;
}

// The factory's state: the ledger, the clone, scratch space, the UI token.
export function stateDirOf(env, workspace) {
  return resolve(env.FACTORY_STATE ?? join(workspace, ".jaiph", "factory", "state"));
}

// Paths, secrets, and process settings. Known before the clone exists.
export function loadConfig(env = process.env) {
  if (!env.FACTORY_WORKSPACE) throw new Error("set FACTORY_WORKSPACE to the git repository the factory works on");
  const workspace = resolve(env.FACTORY_WORKSPACE);
  const stateDir = stateDirOf(env, workspace);
  const cloneDir = join(stateDir, "clone");
  const host = env.FACTORY_HOST ?? "127.0.0.1";
  const { token, source: tokenSource } = resolveToken(env, stateDir);
  const loopback = ["127.0.0.1", "localhost", "::1"].includes(host);
  if (!loopback && tokenSource === "off") {
    throw new Error("FACTORY_TOKEN=off is allowed only on loopback; unset it, or bind FACTORY_HOST to 127.0.0.1");
  }
  if (!loopback && !token) {
    throw new Error("FACTORY_TOKEN is required when FACTORY_HOST is not loopback; set it, or run jaiph-factory init to store one");
  }
  const isolation = oneOf(env.FACTORY_ISOLATION ?? "host", ISOLATION, "FACTORY_ISOLATION");
  return {
    ...DEFAULTS,
    project: env.FACTORY_PROJECT || basename(workspace),
    home: FACTORY_HOME,
    version: FACTORY_VERSION,
    workspace,
    stateDir,
    cloneDir,
    scratchDir: join(stateDir, "scratch"),
    handoffDir: join(stateDir, "handoff"),
    contextDir: join(stateDir, "context"),
    // The run archive, and the cache compressed runs are unpacked into.
    archiveDir: join(stateDir, "archive"),
    archiveCacheDir: join(stateDir, "archive-open"),
    // Set again from factory.json by applyBehaviour.
    retention: validateRetention({}),
    context: [],
    runsDir: resolve(env.FACTORY_RUNS ?? join(workspace, ".jaiph", "runs")),
    // Set by applyFlowsSetting from factory.json's "flows".
    flowsRel: DEFAULT_FLOWS,
    flowsDir: join(cloneDir, DEFAULT_FLOWS),
    entry: join(cloneDir, DEFAULT_FLOWS, "factory.jh"),
    contractFile: join(FACTORY_HOME, "contract.json"),
    configFile: "",
    isolation,
    // Until factory.json is read; main.mjs then resolves it with the setting.
    workerImage: resolveWorkerImage("", env),
    workerImageSetting: "",
    workerMemory: env.FACTORY_WORKER_MEMORY ?? "",
    workerRuns: oneOf(env.FACTORY_WORKER_RUNS ?? "api", ["api", "mount"], "FACTORY_WORKER_RUNS"), // workers/commands.mjs keepsRuns
    host,
    port: Number(env.FACTORY_PORT ?? 7433),
    token,
    // Where the token came from: env, stored, off or none (token.mjs).
    tokenSource,
    publicHosts: (env.FACTORY_PUBLIC_HOSTS ?? "").split(",").map((entry) => entry.trim()).filter(Boolean),
    jaiph: (env.FACTORY_JAIPH ?? "jaiph").split(/\s+/).filter(Boolean),
    usageCommand: env.FACTORY_USAGE_CMD ?? "",
    cursorCommand: env.FACTORY_CURSOR_CMD ?? "",
    githubApi: env.FACTORY_GITHUB_API ?? "",
    chaosCommand: env.FACTORY_CHAOS_CMD ?? "",
    shippedFlows: env.FACTORY_SHIPPED_FLOWS ? resolve(env.FACTORY_SHIPPED_FLOWS) : join(FACTORY_HOME, "flows"),
    children: [],
    parent: null,
    demo: env.FACTORY_DEMO === "1",
    // Restarted on RESTART_EXIT; only our own launcher (launched) applies an update.
    supervised: env.FACTORY_SUPERVISED === "1", launched: env.FACTORY_SUPERVISED === "1" && env.FACTORY_LAUNCHED === "1",
    tickMs: Number(env.FACTORY_TICK_MS ?? 5000),
    // Until factory.json is read; main.mjs then resolves it with max_agents.
    maxConcurrent: Number(env.FACTORY_MAX_CONCURRENT ?? 4),
    maxAgentsFromEnv: false,
    env,
  };
}

export const DEFAULT_FLOWS = ".jaiph/factory/flows";
// The exit status that asks the launcher (bin/factory or a supervisor) to
// start the factory again.
export const RESTART_EXIT = 75;

// Where the factory's workflows live, relative to the repository:
// factory.json's "flows", or .jaiph/factory/flows. A repository can serve
// workflows it keeps elsewhere (this engine serves its own flows/).
export function applyFlowsSetting(config, value = DEFAULT_FLOWS) {
  const rel = String(value ?? "").replace(/\/+$/, "");
  const parts = rel.split("/");
  if (!rel || rel.startsWith("/") || parts.some((part) => !part || part === "." || part === "..")
    || rel.startsWith(".jaiph/runs") || rel.startsWith(".jaiph/factory/state") || rel.startsWith(".jaiph/factory/skills") || rel.startsWith(".jaiph/factory/scorers")) {
    throw new Error(`"flows" must be a directory inside the repository, like flows or .jaiph/factory/flows; got "${value}"`);
  }
  config.flowsRel = rel;
  config.flowsDir = join(config.cloneDir, rel);
  config.entry = join(config.cloneDir, rel, "factory.jh");
  return config;
}

// One start log line per old factory.json setting: a name still read under
// its new key, and a key this factory no longer reads.
export function legacyNotes(config) {
  return [
    config.legacyPolicyNote || "",
    config.legacyBuildFloor ? "factory.json sets policy.build_floor_percent, which is ignored now: every agent slot is shared (max_agents, docs/capacity.md)" : "",
    config.legacyChecks?.length ? `factory.json sets ${config.legacyChecks.join(" and ")}, which ${config.legacyChecks.length > 1 ? "are" : "is"} ignored now: Build runs the affected tests and Integrate runs the full check (docs/configuration.md)` : "",
    config.legacyConnectors ? "factory.json lists connectors, which this factory no longer reads: add an import schedule instead (docs/schedules.md)" : "",
  ].filter(Boolean);
}

// Behaviour. Read after the clone exists: FACTORY_CONFIG if set, else the
// repository's own .jaiph/factory/factory.json, else the shipped defaults.
export function loadBehaviour(config) {
  const inRepo = join(config.cloneDir, ".jaiph", "factory", "factory.json");
  config.ownFile = Boolean(config.env.FACTORY_CONFIG) || existsSync(inRepo);
  const file = config.env.FACTORY_CONFIG ? resolve(config.env.FACTORY_CONFIG) : config.ownFile ? inRepo : join(FACTORY_HOME, "factory.config.json");
  config.configFile = file;
  // Settings writes the repository's own file, never FACTORY_CONFIG or the shipped defaults.
  config.settingsWritable = file === inRepo;
  config.localFile = join(config.stateDir, "local.json");
  const repo = readJson(file);
  const local = readLocal(config.localFile);
  if (local) assertKnown(local, POLICY_KEYS());
  config.localOverlay = local ?? {};
  const probe = { ...config };
  applyBehaviour(probe, repo);
  config.repoPolicy = probe.policy;
  const applied = applyBehaviour(config, mergeFactory(repo, local));
  writeShipEnvNames(config.stateDir, heldEnvNames(applied));
  return applied;
}

function validateAuthor(value) {
  if (typeof value !== "string" || !/^[^<>\n]+<[^<>\s@]+@[^<>\s]+>$/.test(value.trim())) throw new Error('commit_author must look like "Name <email@example.com>"');
  return value.trim();
}

// Applies one factory.json to `config`, validating every part. Used to load it and to check a change from the Settings page before it is committed.
export function applyBehaviour(config, raw) {
  assertKnown(raw, POLICY_KEYS());
  applyFlowsSetting(config, raw.flows);
  config.base_branch = raw.base_branch ?? config.base_branch;
  config.check = String(raw.check ?? "");
  config.legacyChecks = [raw.build_check !== undefined ? "build_check" : "", raw.policy?.max_parallel_checks !== undefined ? "policy.max_parallel_checks" : ""].filter(Boolean);
  config.docs_paths = raw.docs_paths ?? DEFAULTS.docs_paths;
  // The author of landed commits, "Name <email>"; "" is Jaiph Factory.
  config.commitAuthor = raw.commit_author === undefined || raw.commit_author === "" ? "" : validateAuthor(raw.commit_author);
  config.legacyPolicyNote = policyKeyNote(raw.policy);
  const migrated = migratePolicy(raw.policy);
  config.policy = validatePolicy({ ...DEFAULTS.policy, ...migrated });
  config.policySet = config.ownFile === false ? [] : Object.keys(migrated); // this factory's own keys: the parent's gates, the score minimums
  config.retention = validateRetention(raw);
  config.updateCheck = raw.update_check !== false;
  config.accounts = normalizeAccounts(raw.accounts);
  config.autoUpdate = raw.auto_update === "patch"; // exactly "patch"; policy.auto_update is not consent
  if (!Array.isArray(raw.schedules ?? [])) throw new Error("schedules must be a list");
  config.schedules = (raw.schedules ?? []).map(validateSchedule);
  config.legacyBuildFloor = raw.policy?.build_floor_percent !== undefined;
  // Connectors were replaced by import schedules; an old list is not read.
  config.legacyConnectors = Array.isArray(raw.connectors) && raw.connectors.length > 0;
  config.children = validateChildren(raw.children ?? []);
  config.workerImageSetting = raw.worker_image === undefined || raw.worker_image === "" ? "" : validateWorkerImage(raw.worker_image);
  config.workerHost = String(raw.worker_host ?? "").trim();
  config.workerSsh = raw.worker_ssh ?? [];
  config.parent = validateParent(raw.parent);
  config.context = (raw.context ?? []).map((entry) => validateContext(entry, config.workspace));
  if (new Set(config.context.map((entry) => entry.name)).size !== config.context.length) throw new Error("context names must be unique");
  if (raw.project && !config.env.FACTORY_PROJECT) config.project = raw.project;
  if (new Set(config.schedules.map((schedule) => schedule.id)).size !== config.schedules.length) throw new Error("schedule ids must be unique");
  installShipEnv(config, raw);
  return config;
}
