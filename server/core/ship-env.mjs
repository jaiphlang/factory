// Credentials for a custom ship flow. factory.json `ship_env` names variables;
// the values are the factory's own environment. Only the host's `ship` run
// is granted them. Every other def is
// granted empty when it declares the name. Agents are not granted these
// names, even when one is also an agent credential.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { REDACTED, redactSecrets } from "./redact.mjs";

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
// A longer value is removed wherever those characters occur. A shorter one is
// removed only as its own token, so it cannot survive in a log and is not cut
// out of a longer word.
const MIN_VALUE = 8;

export const shipRunsDir = (stateDir) => join(stateDir, "ship-runs");

// Names the factory grants or sets itself. The grants come from
// contract.json; the rest is the worker env the factory writes.
const WORKER_SET = ["FACTORY_TOKEN", "FACTORY_SUPERVISED", "FACTORY_DECLARED_ENV", "FACTORY_ENTRY", "FACTORY_DEMO"];
const SYSTEM = ["PATH", "HOME", "NODE_OPTIONS"];
const SYSTEM_PREFIX = ["LD_", "DYLD_", "JAIPH_"];
const GRANTED = JSON.parse(readFileSync(new URL("../../contract.json", import.meta.url), "utf8")).grants;

// Why `name` cannot be listed in ship_env or in a schedule's env, or "".
export function reservedReason(name) {
  const upper = name.toUpperCase();
  if (SYSTEM.includes(upper) || SYSTEM_PREFIX.some((prefix) => upper.startsWith(prefix))) return "is a system or Jaiph name";
  if (GRANTED.includes(name) || WORKER_SET.includes(name)) return "is set by the factory itself";
  return "";
}

// A list of unique, valid, unreserved names; `label` names the setting in errors.
export function validateEnvNames(value, label) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((name) => typeof name !== "string" || !NAME.test(name))) {
    throw new Error(`${label} must be a list of environment variable names`);
  }
  if (new Set(value).size !== value.length) throw new Error(`${label} names must be unique`);
  for (const name of value) {
    const why = reservedReason(name);
    if (why) throw new Error(`${label} cannot list ${name}: it ${why}`);
  }
  return [...value];
}

export const validateShipEnv = (value) => validateEnvNames(value, "ship_env");

// Every name a worker holds back from the others: ship_env and each
// schedule's env.
export function heldEnvNames(config) {
  return [...new Set([...(config.shipEnv ?? []), ...(config.schedules ?? []).flatMap((schedule) => schedule.env ?? [])])];
}

// Listed names, with the factory's value or "" when unset. Only the ship
// worker is given this map.
export function shipGrantMap(names, env = {}) {
  return Object.fromEntries((names ?? []).map((key) => [key, env[key] ?? ""]));
}

// What one declared key is worth for `def`. Listed names reach `ship` only.
export function grantedValue(def, key, names, env = {}) {
  if (def === "ship" && (names ?? []).includes(key)) return env[key] ?? "";
  return "";
}

// The secret strings to strip from output. Names are not secrets. Any
// non-empty value counts, however short; a blank one is not a secret.
export function shipSecretValues(names, env = {}) {
  return (names ?? []).map((key) => env[key] ?? "").filter((value) => typeof value === "string" && value.length > 0 && /\S/.test(value));
}

// Names only, beside the clone, so the load check can allow them without a
// new env grant. Written when factory.json is loaded, not when a draft is checked.
export function writeShipEnvNames(stateDir, names) {
  if (!stateDir) return;
  mkdirSync(stateDir, { recursive: true });
  const list = names ?? [];
  writeFileSync(join(stateDir, "ship-env-names"), list.length ? `${list.join("\n")}\n` : "", { mode: 0o600 });
}

// Writes `shipEnv` and `shipSecrets` onto `config` from one factory.json.
// `config.schedules` is already set. The secrets are the values of ship_env
// and of every schedule's env: all are stripped from output.
export function installShipEnv(config, raw) {
  config.shipEnv = validateShipEnv(raw?.ship_env);
  config.shipSecrets = shipSecretValues(heldEnvNames(config), config.env ?? {});
}

// `--env` for the ship worker. A real value is forwarded from that process,
// so the command line does not carry it. An empty one is granted empty.
export function applyShipGrants(args, grants) {
  if (!grants) return args;
  for (const [key, value] of Object.entries(grants)) {
    const grant = value ? key : `${key}=`;
    const index = args.findIndex((arg, i) => args[i - 1] === "--env" && (arg === key || arg.startsWith(`${key}=`)));
    if (index >= 0) args[index] = grant;
    else args.push("--env", grant);
  }
  return args;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function redactValues(text, values = []) {
  const secrets = [...new Set((values ?? []).filter((value) => typeof value === "string" && value.length > 0 && /\S/.test(value)))];
  secrets.sort((a, b) => b.length - a.length);
  let out = String(text ?? "");
  for (const value of secrets) {
    if (value.length >= MIN_VALUE) out = out.split(value).join(REDACTED);
    else out = out.replace(new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(value)}(?![A-Za-z0-9_])`, "g"), REDACTED);
  }
  return out;
}

// Literal values, then the existing pattern redaction.
export function redactRun(text, values = []) {
  return redactSecrets(redactValues(text, values));
}

export function redactTree(value, values = []) {
  if (!values?.length || value === undefined) return value;
  // A JSON copy: what is redacted here is sent as JSON, and issues are
  // read-only views (ledger/views.mjs) that structuredClone cannot copy.
  return redactInPlace(JSON.parse(JSON.stringify(value)), values);
}

export function redactInPlace(value, values = []) {
  if (!values?.length) return value;
  if (typeof value === "string") return redactValues(value, values);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) value[i] = redactInPlace(value[i], values);
    return value;
  }
  if (value && typeof value === "object") {
    for (const key of Object.keys(value)) value[key] = redactInPlace(value[key], values);
    return value;
  }
  return value;
}
