// The merge gate's comparison. A child factory's own values for the four
// settings below apply only when they are stricter than its parent's; a
// looser value is ignored. Nothing else in the policy is compared here.

import { adoptPolicyKeys } from "../core/policy-keys.mjs";
import { foldPath } from "../core/patch.mjs";

export const GATE_KEYS = ["min_safety", "auto_land_max_lines", "sensitive_paths", "auto_land"];

// Shown when a child has a parent but has never read a policy from it.
// The same sentence is the merge gate's reason and the Settings note.
export const PARENT_UNREAD = "the parent's policy has not been read; nothing merges until it has";

const setOf = (keys) => (keys instanceof Set ? keys : new Set(keys ?? []));

// The four gate values from a parent answer, or null when it is not usable.
// A bad answer is ignored so the last good policy stays in force.
export function readParentPolicy(policy) {
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) return null;
  const adopted = adoptPolicyKeys(policy).policy;
  const { min_safety, auto_land, auto_land_max_lines, sensitive_paths } = adopted;
  if (!Number.isInteger(min_safety) || min_safety < 1 || min_safety > 11) return null;
  if (auto_land !== "low" && auto_land !== "off") return null;
  if (!Number.isInteger(auto_land_max_lines) || auto_land_max_lines < 1) return null;
  if (!Array.isArray(sensitive_paths) || sensitive_paths.some((entry) => typeof entry !== "string" || !entry)) return null;
  return { min_safety, auto_land, auto_land_max_lines, sensitive_paths: [...sensitive_paths] };
}

function numberNote(child, parent, side = "above") {
  return `${child} is ${side} the parent's ${parent}, so ${parent} applies`;
}

// Lower wins. An absent own key, or one that is not lower, stays the parent's.
function lower(key, parent, own, keys) {
  if (!keys.has(key) || own[key] === parent[key]) return { value: parent[key], source: "parent", note: "" };
  if (own[key] < parent[key]) return { value: own[key], source: "own", note: "" };
  return { value: parent[key], source: "parent", note: numberNote(own[key], parent[key]) };
}

// Higher wins: a minimum (min_safety) is stricter when it is higher.
function higher(key, parent, own, keys) {
  if (!keys.has(key) || own[key] === parent[key]) return { value: parent[key], source: "parent", note: "" };
  if (own[key] > parent[key]) return { value: own[key], source: "own", note: "" };
  return { value: parent[key], source: "parent", note: numberNote(own[key], parent[key], "below") };
}

// "off" is stricter than "low". Anything else is not a value this gate stores.
function merging(parent, own, keys) {
  if (!keys.has("auto_land") || own.auto_land === parent.auto_land) return { value: parent.auto_land, source: "parent", note: "" };
  if (own.auto_land === "off") return { value: "off", source: "own", note: "" };
  return { value: parent.auto_land, source: "parent", note: "low is ignored; the parent keeps merging off" };
}

function unionPaths(parent, child) {
  const seen = new Set();
  const out = [];
  for (const path of [...parent, ...child]) {
    const key = foldPath(path);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(path);
  }
  return out;
}

function missing(from, against) {
  const have = new Set(against.map((path) => foldPath(path)));
  return from.filter((path) => !have.has(foldPath(path)));
}

function pathNote(kept) {
  if (!kept.length) return "";
  if (kept.length > 1) return `${kept.length} parent paths stay; a shorter list does not drop them`;
  const name = kept[0].length > 36 ? `${kept[0].slice(0, 35)}…` : kept[0];
  return `${name} stays; a shorter list does not drop it`;
}

// Extra paths apply. A path the parent lists is never dropped.
function paths(parent, own, keys) {
  const base = parent.sensitive_paths ?? [];
  if (!keys.has("sensitive_paths")) return { value: [...base], source: "parent", note: "" };
  const child = own.sensitive_paths ?? [];
  const added = missing(child, base);
  const kept = missing(base, child);
  if (!added.length) return { value: [...base], source: "parent", note: pathNote(kept) };
  return { value: unionPaths(base, child), source: "own", note: pathNote(kept) };
}

function pack(parts, held = false) {
  const values = {};
  const sources = {};
  const notes = {};
  for (const [key, part] of Object.entries(parts)) {
    values[key] = part.value;
    sources[key] = part.source;
    if (part.note) notes[key] = part.note;
  }
  return { held, values, sources, notes };
}

// `parent` is the last policy read from the parent, or null when none has
// been read. `ownKeys` names the gate keys this factory set itself; a key
// that is only an engine default is not one of them. Keys the child did not
// set come from the parent. With no parent policy yet, nothing merges.
export function tightenPolicy(parent, own, ownKeys) {
  const keys = setOf(ownKeys);
  if (!parent) {
    return pack({
      min_safety: { value: own.min_safety, source: keys.has("min_safety") ? "own" : "parent", note: "" },
      auto_land_max_lines: { value: own.auto_land_max_lines, source: keys.has("auto_land_max_lines") ? "own" : "parent", note: "" },
      sensitive_paths: { value: [...(own.sensitive_paths ?? [])], source: keys.has("sensitive_paths") ? "own" : "parent", note: "" },
      auto_land: { value: "off", source: "parent", note: PARENT_UNREAD },
    }, true);
  }
  return pack({
    min_safety: higher("min_safety", parent, own, keys),
    auto_land_max_lines: lower("auto_land_max_lines", parent, own, keys),
    sensitive_paths: paths(parent, own, keys),
    auto_land: merging(parent, own, keys),
  });
}
