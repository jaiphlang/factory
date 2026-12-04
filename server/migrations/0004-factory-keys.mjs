// Rewrites factory.json keys and commits that one file in the clone, the way
// a Settings save does, with one Activity note. pull_env becomes ship_env.
// policy.build_floor_percent and policy.max_drift_minutes are removed.
// A second run changes nothing. Other uncommitted files are not committed.

import { existsSync, readFileSync } from "node:fs";

import { validateShipEnv } from "../core/ship-env.mjs";

export const id = "0004-factory-keys";
export const touches = ["factory.json", "ledger"];

const DROPPED = ["build_floor_percent", "max_drift_minutes"];

function asShipEnv(value) {
  try {
    return validateShipEnv(value);
  } catch {
    throw new Error("pull_env must be a list of environment variable names to become ship_env");
  }
}

function removedPhrase(names) {
  const labeled = names.map((name) => `policy.${name}`);
  if (labeled.length < 2) return `removed ${labeled[0]}`;
  return `removed ${labeled.slice(0, -1).join(", ")} and ${labeled[labeled.length - 1]}`;
}

// A new object. `raw` is left as it was. `changed` is false when none of
// the keys this migration knows are present.
export function rewriteFactoryKeys(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("factory.json must be a JSON object");
  const next = {};
  const parts = [];
  let renamed = false;
  let droppedPull = false;
  for (const [key, value] of Object.entries(raw)) {
    if (key === "pull_env") {
      if (!Object.hasOwn(raw, "ship_env")) {
        next.ship_env = asShipEnv(value);
        renamed = true;
      } else droppedPull = true;
      continue;
    }
    if (key === "policy" && value && typeof value === "object" && !Array.isArray(value)) {
      const policy = {};
      const removed = DROPPED.filter((name) => Object.hasOwn(value, name));
      for (const [name, item] of Object.entries(value)) {
        if (!DROPPED.includes(name)) policy[name] = item;
      }
      next.policy = policy;
      if (removed.length) parts.push(removedPhrase(removed));
      continue;
    }
    next[key] = value;
  }
  if (renamed) parts.unshift("pull_env is now ship_env");
  else if (droppedPull) parts.unshift("removed pull_env because ship_env is already set");
  return { next, summary: parts.join("; "), changed: parts.length > 0 };
}

export async function up(ctx) {
  if (!ctx.factoryJson || !existsSync(ctx.factoryJson)) return;
  let text;
  try {
    text = readFileSync(ctx.factoryJson, "utf8");
  } catch (error) {
    throw new Error(`factory.json could not be read: ${String(error.message).split("\n")[0]}`);
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("factory.json is not valid JSON");
  }
  const rewritten = rewriteFactoryKeys(raw);
  if (!rewritten.changed) return;
  const content = `${JSON.stringify(rewritten.next, null, 2)}\n`;
  if (content === text) return;
  if (typeof ctx.commitFactoryFile !== "function") throw new Error("no commit was provided for factory.json");
  const result = ctx.commitFactoryFile(content, `Rewrite factory.json: ${rewritten.summary}`);
  if (!result?.committed && !result?.wrote) return;
  await ctx.store.logDispatch({
    at: new Date().toISOString(),
    kind: "control",
    note: `Rewrote factory.json: ${rewritten.summary}.`,
    by: "factory",
  });
}
