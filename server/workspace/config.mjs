// Resolves where the factory lives and how it behaves. Paths and secrets come
// from the environment; behaviour comes from a JSON file that is versioned
// with the repository (.jaiph/factory/factory.json).
//
// Layout inside the repository the factory works on:
//
//   .jaiph/factory/flows/        the factory's workflows (versioned)
//   .jaiph/factory/skills/       skills the audits use (versioned)
//   .jaiph/factory/factory.json  behaviour (versioned)
//   .jaiph/factory/state/        ledger, the factory's clone, scratch, related repositories (ignored)
//   .jaiph/runs/                 Jaiph's run journal

import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parseCron } from "../core/cron.mjs";
import { validateContext } from "./context.mjs";

export const FACTORY_HOME = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export const PROPOSAL_MODES = ["manual", "auto"];
export const AUTO_MERGE = ["low", "off"];
export const ISOLATION = ["host", "docker"];
export const CONNECTOR_TYPES = ["github"];
export const FALLBACKS = ["off", "cursor"];
// Cursor model names: letters, digits and the punctuation Cursor uses in
// parameterized names, e.g. gpt-5, sonnet-4-thinking, gpt-5[reasoning=high].
const MODEL_NAME = /^[A-Za-z0-9._:=,\[\]-]{0,80}$/;

const DEFAULTS = {
  project: "",
  base_branch: "",
  check: "",
  docs_paths: "README.md docs/",
  policy: {
    risk_threshold: 3,
    proposals: "manual",
    auto_merge: "low",
    auto_merge_max_lines: 200,
    sensitive_paths: [],
    usage_gate: true,
    usage_threshold: 90,
    max_parallel_builds: 1,
    max_runs_per_day: 80,
    max_review_fixes: 2,
    // When the Claude usage gate holds: "off" waits, "cursor" continues with
    // Cursor. fallback_models maps triage's model choice to Cursor names;
    // "" lets Cursor pick its own default.
    fallback: "off",
    fallback_models: { sonnet: "", opus: "" },
  },
  schedules: [],
};

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`cannot read factory config ${path}: ${error.message}`);
  }
}

function oneOf(value, allowed, label) {
  if (!allowed.includes(value)) {
    throw new Error(`${label} must be one of ${allowed.join(", ")}; got "${value}"`);
  }
  return value;
}

export function validatePolicy(policy) {
  if (!Number.isInteger(policy.risk_threshold) || policy.risk_threshold < 0 || policy.risk_threshold > 10) {
    throw new Error("policy.risk_threshold must be a whole number from 0 to 10");
  }
  oneOf(policy.proposals, PROPOSAL_MODES, "policy.proposals");
  oneOf(policy.auto_merge, AUTO_MERGE, "policy.auto_merge");
  for (const key of ["max_parallel_builds", "max_runs_per_day", "auto_merge_max_lines"]) {
    if (!Number.isInteger(policy[key]) || policy[key] < 1) {
      throw new Error(`policy.${key} must be a positive integer`);
    }
  }
  if (!Number.isInteger(policy.max_review_fixes) || policy.max_review_fixes < 0) {
    throw new Error("policy.max_review_fixes must be zero or a positive integer");
  }
  if (!Number.isInteger(policy.usage_threshold) || policy.usage_threshold < 1 || policy.usage_threshold > 100) {
    throw new Error("policy.usage_threshold must be a whole number from 1 to 100");
  }
  if (typeof policy.usage_gate !== "boolean") throw new Error("policy.usage_gate must be true or false");
  oneOf(policy.fallback, FALLBACKS, "policy.fallback");
  const models = policy.fallback_models;
  if (!models || typeof models !== "object" || Object.keys(models).some((key) => !["sonnet", "opus"].includes(key))
    || Object.values(models).some((name) => typeof name !== "string" || !MODEL_NAME.test(name))) {
    throw new Error("policy.fallback_models must map sonnet and opus to Cursor model names");
  }
  if (!Array.isArray(policy.sensitive_paths) || policy.sensitive_paths.some((entry) => typeof entry !== "string")) {
    throw new Error("policy.sensitive_paths must be a list of path prefixes");
  }
  return policy;
}

// Older files set plan_approval; it becomes the threshold it stood for.
const LEGACY_APPROVAL = { always: 0, risky: 3, never: 10 };

export function migratePolicy(policy = {}) {
  const { plan_approval: legacy, ...rest } = policy;
  if (rest.risk_threshold === undefined && legacy in LEGACY_APPROVAL) rest.risk_threshold = LEGACY_APPROVAL[legacy];
  return rest;
}

function validateSchedule(schedule) {
  if (!/^[a-z0-9][a-z0-9_-]{0,40}$/.test(schedule.id ?? "")) {
    throw new Error(`schedule id must be lowercase letters, digits, "-" or "_": "${schedule.id}"`);
  }
  parseCron(schedule.cron);
  return {
    id: schedule.id,
    title: schedule.title ?? schedule.id,
    def: schedule.def,
    cron: schedule.cron,
    args: schedule.args ?? {},
    enabled: schedule.enabled !== false,
  };
}

// A connector polls a tracker for issues and files them in the inbox.
function validateConnector(connector) {
  if (!/^[a-z0-9][a-z0-9_-]{0,40}$/.test(connector.id ?? "")) {
    throw new Error(`connector id must be lowercase letters, digits, "-" or "_": "${connector.id}"`);
  }
  oneOf(connector.type, CONNECTOR_TYPES, `connector "${connector.id}" type`);
  const cron = connector.cron ?? "*/10 * * * *";
  parseCron(cron);
  const trusted = connector.trusted_authors ?? [];
  if (!Array.isArray(trusted) || trusted.some((entry) => typeof entry !== "string")) {
    throw new Error(`connector "${connector.id}" trusted_authors must be a list of logins`);
  }
  return {
    id: connector.id,
    type: connector.type,
    // "" means: the GitHub repository your checkout's origin points at.
    project: String(connector.project ?? ""),
    // Only issues carrying this label are imported. "" imports every open issue.
    label: connector.label === undefined ? "factory" : String(connector.label),
    cron,
    trusted_authors: trusted,
    write_back: connector.write_back !== false,
    enabled: connector.enabled !== false,
  };
}

// Paths, secrets, and process settings. Known before the clone exists.
export function loadConfig(env = process.env) {
  if (!env.FACTORY_WORKSPACE) {
    throw new Error("set FACTORY_WORKSPACE to the git repository the factory works on");
  }
  const workspace = resolve(env.FACTORY_WORKSPACE);
  const factoryDir = join(workspace, ".jaiph", "factory");
  const stateDir = resolve(env.FACTORY_STATE ?? join(factoryDir, "state"));
  const cloneDir = join(stateDir, "clone");
  const host = env.FACTORY_HOST ?? "127.0.0.1";
  const token = env.FACTORY_TOKEN ?? "";
  const loopback = ["127.0.0.1", "localhost", "::1"].includes(host);
  if (!loopback && !token) {
    throw new Error("FACTORY_TOKEN is required when FACTORY_HOST is not loopback");
  }
  const isolation = oneOf(env.FACTORY_ISOLATION ?? "host", ISOLATION, "FACTORY_ISOLATION");

  return {
    ...DEFAULTS,
    project: env.FACTORY_PROJECT || basename(workspace),
    home: FACTORY_HOME,
    workspace,
    stateDir,
    cloneDir,
    scratchDir: join(stateDir, "scratch"),
    handoffDir: join(stateDir, "handoff"),
    contextDir: join(stateDir, "context"),
    context: [],
    runsDir: resolve(env.FACTORY_RUNS ?? join(workspace, ".jaiph", "runs")),
    flowsDir: join(cloneDir, ".jaiph", "factory", "flows"),
    entry: join(cloneDir, ".jaiph", "factory", "flows", "factory.jh"),
    contractFile: join(FACTORY_HOME, "contract.json"),
    configFile: "",
    isolation,
    workerImage: env.FACTORY_WORKER_IMAGE ?? "jaiph-factory/worker:latest",
    workerMemory: env.FACTORY_WORKER_MEMORY ?? "",
    host,
    port: Number(env.FACTORY_PORT ?? 7433),
    token,
    publicHosts: (env.FACTORY_PUBLIC_HOSTS ?? "").split(",").map((entry) => entry.trim()).filter(Boolean),
    jaiph: (env.FACTORY_JAIPH ?? "jaiph").split(/\s+/).filter(Boolean),
    usageCommand: env.FACTORY_USAGE_CMD ?? "",
    githubApi: env.FACTORY_GITHUB_API ?? "",
    connectors: [],
    demo: env.FACTORY_DEMO === "1",
    tickMs: Number(env.FACTORY_TICK_MS ?? 5000),
    maxConcurrent: Number(env.FACTORY_MAX_CONCURRENT ?? 4),
    env,
  };
}

// Behaviour. Read after the clone exists: FACTORY_CONFIG if set, else the
// repository's own .jaiph/factory/factory.json, else the shipped defaults.
export function loadBehaviour(config) {
  const inRepo = join(config.cloneDir, ".jaiph", "factory", "factory.json");
  const file = config.env.FACTORY_CONFIG
    ? resolve(config.env.FACTORY_CONFIG)
    : existsSync(inRepo)
      ? inRepo
      : join(FACTORY_HOME, "factory.config.json");
  const raw = readJson(file);
  config.configFile = file;
  config.base_branch = raw.base_branch ?? config.base_branch;
  config.check = String(raw.check ?? "");
  config.docs_paths = raw.docs_paths ?? DEFAULTS.docs_paths;
  config.policy = validatePolicy({ ...DEFAULTS.policy, ...migratePolicy(raw.policy) });
  config.schedules = (raw.schedules ?? []).map(validateSchedule);
  config.connectors = (raw.connectors ?? []).map(validateConnector);
  if (new Set(config.connectors.map((connector) => connector.id)).size !== config.connectors.length) {
    throw new Error("connector ids must be unique");
  }
  config.context = (raw.context ?? []).map((entry) => validateContext(entry, config.workspace));
  if (new Set(config.context.map((entry) => entry.name)).size !== config.context.length) {
    throw new Error("context names must be unique");
  }
  if (raw.project && !config.env.FACTORY_PROJECT) config.project = raw.project;
  const ids = config.schedules.map((schedule) => schedule.id);
  if (new Set(ids).size !== ids.length) throw new Error("schedule ids must be unique");
  return config;
}
