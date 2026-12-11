// This machine's settings. state/local.json sits beside the token, gitignored
// with the rest of the state directory. It is a partial factory.json: policy
// keys replace one by one, and lists and every other value replace. The
// running configuration is the repository file with this file on top.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { foldPath } from "../core/patch.mjs";
import { POLICY_RENAMES } from "../core/policy-keys.mjs";
export { normalizeAccounts } from "./accounts.mjs";

const TOP = new Set([
  "project", "base_branch", "check", "build_check", "docs_paths", "policy", "schedules", "flows",
  "context", "children", "worker_image", "worker_host", "worker_ssh", "parent", "ship_env", "update_check", "auto_update",
  "run_retention_days", "run_archive_max_gb", "run_archive_delete", "connectors", "commit_author", "accounts",
]);

// Accepted and ignored, the same as factory.json (migratePolicy).
const LEGACY_POLICY = new Set([
  "plan_approval", "usage_threshold", "proposals", "build_floor_percent", "auto_update", "max_drift_minutes", "max_parallel_checks",
]);

// Still read this release, then kept under the new name (policy-keys.mjs). Listed when set.
const READ_POLICY = new Set(POLICY_RENAMES.map(([oldKey]) => oldKey));

const DANGER = new Set(["__proto__", "constructor", "prototype"]);

function plain(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

// Unknown keys use this message for factory.json and for state/local.json.
export function assertKnown(raw, policyKeys) {
  if (!plain(raw)) return;
  for (const key of Object.keys(raw)) {
    if (!TOP.has(key)) throw new Error(`unknown key "${key}"`);
  }
  if (!plain(raw.policy)) return;
  for (const key of Object.keys(raw.policy)) {
    if (!policyKeys.includes(key) && !LEGACY_POLICY.has(key) && !READ_POLICY.has(key)) throw new Error(`unknown key "policy.${key}"`);
  }
}

// Missing file: no overrides. A file that is not JSON stops the start.
export function readLocal(path) {
  if (!existsSync(path)) return null;
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new Error(`state/local.json cannot be read: ${String(error.message).replace(/\s+/g, " ")}`);
  }
  try {
    const value = JSON.parse(text);
    if (!plain(value)) throw new Error("state/local.json must be a JSON object.");
    return value;
  } catch (error) {
    if (String(error.message).startsWith("state/local.json")) throw error;
    throw new Error(`state/local.json cannot be read: ${String(error.message).replace(/\s+/g, " ")}`);
  }
}

export function mergeFactory(base, overlay) {
  if (!overlay) return base ?? {};
  const out = {};
  for (const key of Object.keys(base ?? {})) if (!DANGER.has(key)) out[key] = base[key];
  for (const key of Object.keys(overlay)) {
    if (DANGER.has(key)) continue;
    if (key === "policy" && plain(overlay.policy)) {
      const policy = {};
      for (const name of Object.keys(plain(base?.policy) ? base.policy : {})) if (!DANGER.has(name)) policy[name] = base.policy[name];
      for (const name of Object.keys(overlay.policy)) if (!DANGER.has(name)) policy[name] = overlay.policy[name];
      // An old name in the overlay still overrides the repository's new one:
      // drop the base value it would otherwise lose to (policy-keys.mjs).
      for (const [oldKey, newKey] of POLICY_RENAMES) {
        if (Object.hasOwn(overlay.policy, oldKey) && !Object.hasOwn(overlay.policy, newKey)) delete policy[newKey];
      }
      out.policy = policy;
    } else {
      out[key] = overlay[key];
    }
  }
  return out;
}

// Dotted keys the overlay sets, skipping legacy policy keys that are ignored.
export function overlayKeys(overlay) {
  if (!plain(overlay)) return [];
  const keys = [];
  for (const key of Object.keys(overlay)) {
    if (key === "policy" && plain(overlay.policy)) {
      for (const name of Object.keys(overlay.policy)) if (!LEGACY_POLICY.has(name)) keys.push(`policy.${name}`);
    } else if (key !== "policy") keys.push(key);
  }
  return keys;
}

// The name in force after a load, else the name a file still uses.
const landMode = (policy) => policy.auto_land ?? policy.auto_merge;
const landLines = (policy) => policy.auto_land_max_lines ?? policy.auto_merge_max_lines;

// An overlay that loosens landing, in the order the Floor lists them.
export function looseLanding(repo, effective) {
  if (!repo || !effective) return [];
  const notes = [];
  if (effective.min_safety < repo.min_safety) notes.push("lowest safety accepted without you");
  if (landMode(repo) !== "low" && landMode(effective) === "low") notes.push("landing without you");
  if (landLines(effective) > landLines(repo)) notes.push("largest patch landed without you");
  const have = new Set((effective.sensitive_paths ?? []).map((path) => foldPath(path)));
  if ((repo.sensitive_paths ?? []).some((path) => !have.has(foldPath(path)))) notes.push("sensitive paths");
  if (effective.min_confidence < repo.min_confidence) notes.push("lowest confidence");
  if (effective.min_quality < repo.min_quality) notes.push("lowest quality");
  return notes;
}

export function writeLocalFile(path, overlay) {
  if (!plain(overlay) || !Object.keys(overlay).length) {
    rmSync(path, { force: true });
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(overlay, null, 2)}\n`);
}
