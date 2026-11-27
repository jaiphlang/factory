// The few policy constants the control plane reads from the workflows'
// lib/agents.jh: deep_from_risk, for the tier it passes to build and
// review, and budget_<stage>_minutes, the time budget it enforces on a
// run. The workflows own the values; the factory parses `const name =
// "value"` lines from the file in its clone, without running Jaiph, so a
// budget applies the moment a workflow change lands. A stage whose
// budget_<stage>_minutes is missing, or not a positive number, has no
// budget; a missing deep_from_risk is 7, as shipped.

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { normalizeRisk } from "../core/risk.mjs";

export const DEFAULT_DEEP_FROM_RISK = 7;

// The budget (and spend) stage of a run, by its def. Defs with no stage
// (validate_landed, ship, ask, doctor, …) have no budget. A scheduled run that
// calls an agent counts as "audit" (budgetMinutes): the factory names no
// schedule def.
const DEF_STAGE = {
  triage: "triage",
  build: "build",
  rewire: "rewire",
  edit_flows: "rewire", // stored def name
  review: "review",
  review_patch: "review", // stored def name
  integrate: "integrate",
  check_patch: "integrate", // stored def name
  sync: "sync",
  undo: "undo",
  review_merge: "integrate", // stored def name
};

export function stageOfDef(def) {
  return DEF_STAGE[def] ?? "";
}

const CONST = /^const\s+([a-z_][a-z0-9_]*)\s*=\s*"([^"\n]*)"[ \t]*(?:#.*)?$/gm;

// { name: value } of every one-line `const name = "value"` in `text`.
export function parsePolicy(text) {
  const out = {};
  for (const match of String(text ?? "").matchAll(CONST)) out[match[1]] = match[2];
  return out;
}

function positive(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

export function agentsFile(factory) {
  const { cloneDir, flowsRel } = factory.config ?? {};
  return cloneDir ? join(cloneDir, flowsRel ?? ".jaiph/factory/flows", "lib", "agents.jh") : null;
}

// The constants of the clone's agents.jh, read again when the file changes.
export function agentPolicy(factory) {
  const file = agentsFile(factory);
  if (!file) return {};
  let stamp = "";
  try {
    const stat = statSync(file);
    stamp = `${stat.size}:${stat.mtimeMs}`;
  } catch {
    return {};
  }
  const cached = factory.agentPolicyCache;
  if (cached?.file === file && cached.stamp === stamp) return cached.values;
  let values = {};
  try {
    values = parsePolicy(readFileSync(file, "utf8"));
  } catch {
    values = {};
  }
  factory.agentPolicyCache = { file, stamp, values };
  return values;
}

// The budget stage of an active run: its def's stage, or "audit" for a
// scheduled run of a def that takes `readings` (it calls an agent).
export function stageOfRun(factory, entry) {
  const stage = stageOfDef(entry?.def);
  if (stage) return stage;
  return entry?.schedule && factory.defParams?.[entry.def]?.includes("readings") ? "audit" : "";
}

// Minutes the run `entry` ({def, schedule}) may take, or null when it has
// no budget. A bare def name is read as an unscheduled run of it.
export function budgetMinutes(factory, entry) {
  const stage = stageOfRun(factory, typeof entry === "string" ? { def: entry } : entry);
  if (!stage) return null;
  return positive(agentPolicy(factory)[`budget_${stage}_minutes`], null);
}

export function deepFromRisk(factory) {
  return positive(agentPolicy(factory).deep_from_risk, DEFAULT_DEEP_FROM_RISK);
}

// The tier build and review get: deep from deep_from_risk up, quick below
// it. An issue with no readable risk counts as 10 (normalizeRisk), so deep.
export function riskTier(factory, issue) {
  return normalizeRisk(issue?.risk) >= deepFromRisk(factory) ? "deep" : "quick";
}
