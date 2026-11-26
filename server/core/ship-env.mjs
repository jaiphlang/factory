// Credentials for a custom ship flow. factory.json `ship_env` names variables;
// the values are the factory's own environment. Only the host's `ship` run
// is granted them. Every other def, including the pull_into fallback, is
// granted empty when it declares the name. Agents are not granted these
// names, even when one is also an agent credential.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { REDACTED, redactSecrets } from "./redact.mjs";

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
// A longer value is removed wherever those characters occur. A shorter one is
// removed only as its own token, so it cannot survive in a log and is not cut
// out of a longer word.
const MIN_VALUE = 8;

export const shipRunsDir = (stateDir) => join(stateDir, "ship-runs");

export function validateShipEnv(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((name) => typeof name !== "string" || !NAME.test(name))) {
    throw new Error("ship_env must be a list of environment variable names");
  }
  if (new Set(value).size !== value.length) throw new Error("ship_env names must be unique");
  return [...value];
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
export function installShipEnv(config, raw) {
  const names = validateShipEnv(raw?.ship_env);
  config.shipEnv = names;
  config.shipSecrets = shipSecretValues(names, config.env ?? {});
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
  if (!values?.length) return value;
  return redactInPlace(structuredClone(value), values);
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
