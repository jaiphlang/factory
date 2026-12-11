// Rewrites factory.json policy names and commits that one file in the clone,
// the way a Settings save does, with one Activity note. auto_merge becomes
// auto_land, auto_merge_max_lines becomes auto_land_max_lines, and
// merge_batch becomes check_batch. The new name wins when both are set.
// A second run changes nothing. Other uncommitted files are not committed.

import { existsSync, readFileSync } from "node:fs";

export const id = "0005-land-keys";
export const touches = ["factory.json", "ledger"];

// This migration's own renames, fixed when it shipped. Later renames in
// core/policy-keys.mjs get their own migration (0009 for risk_threshold).
const LAND_RENAMES = [
  ["auto_merge", "auto_land"],
  ["auto_merge_max_lines", "auto_land_max_lines"],
  ["merge_batch", "check_batch"],
];

function taken(oldKey, newKey, value) {
  if (newKey === "auto_land") {
    if (value !== "low" && value !== "off") throw new Error(`policy.${oldKey} must be low or off to become policy.${newKey}`);
    return value;
  }
  if (!Number.isInteger(value) || value < 1) throw new Error(`policy.${oldKey} must be a positive integer to become policy.${newKey}`);
  return value;
}

// A new object. `raw` is left as it was. `changed` is false when none of
// the names this migration knows are present.
export function rewriteLandKeys(raw) {
  return rewritePolicyKeys(raw, LAND_RENAMES, taken);
}

// Renames each [old, new] policy key of `renames` in `raw`; `take(old, new,
// value)` checks the value and gives the one the new key stores.
export function rewritePolicyKeys(raw, renames, take) {
  const RENAMED = new Map(renames);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("factory.json must be a JSON object");
  const policy = raw.policy;
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) return { next: raw, summary: "", changed: false };
  const nextPolicy = {};
  const parts = [];
  for (const [name, item] of Object.entries(policy)) {
    const newKey = RENAMED.get(name);
    if (!newKey) {
      nextPolicy[name] = item;
      continue;
    }
    if (!Object.hasOwn(policy, newKey)) {
      nextPolicy[newKey] = take(name, newKey, item);
      parts.push(`policy.${name} is now policy.${newKey}`);
    } else parts.push(`removed policy.${name} because policy.${newKey} is already set`);
  }
  if (!parts.length) return { next: raw, summary: "", changed: false };
  const next = {};
  for (const [key, value] of Object.entries(raw)) next[key] = key === "policy" ? nextPolicy : value;
  return { next, summary: parts.join("; "), changed: true };
}

export function up(ctx) {
  return commitFactoryRewrite(ctx, rewriteLandKeys);
}

// Reads the clone's factory.json, applies `rewrite` and commits the file
// alone with one Activity note; nothing when there is nothing to rename.
export async function commitFactoryRewrite(ctx, rewrite) {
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
  const rewritten = rewrite(raw);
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
