// Repository settings are .jaiph/factory/factory.json. A save to the
// repository commits that file. A save to this machine writes state/local.json
// and applies at once, with no commit. The running configuration is the
// repository file with the machine file on top. A local value is never
// written into the committed file.
//
// Older factories kept page changes in the ledger (state.policy,
// state.check, a schedule's cron and on/off). Those are folded into the
// first repository write and dropped once it lands.

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { ActionError } from "../core/errors.mjs";
import {
  POLICY_KEYS, SCORERS, adoptPolicyKeys, applyBehaviour, loadBehaviour, looseLanding, mergeFactory, migratePolicy, overlayKeys, resolveMaxAgents, scorerPath, withMinimum, writeLocalFile,
} from "../workspace/index.mjs";

const FILE = ".jaiph/factory/factory.json";
const NUMBERS = ["max_agents", "max_parallel_builds", "check_batch", "max_runs_per_day", "auto_land_max_lines", "max_review_fixes", "min_safety", "min_confidence", "min_quality", "rebuild_below_quality", "stall_minutes", "pause_grace_minutes"];
const CHOICES = ["auto_land"];

// Ledger values from older factories that the file does not have yet.
function legacy(factory) {
  const state = factory.store.state;
  const schedules = Object.entries(state.schedules ?? {}).filter(([, saved]) => saved.cron !== undefined || saved.enabled !== undefined);
  // A new ledger starts with policy {} and check null: only real values count.
  const policy = state.policy && Object.keys(state.policy).length ? state.policy : null;
  const check = typeof state.check === "string" ? state.check : undefined;
  return { policy, check, schedules };
}

export function hasLegacySettings(factory) {
  const old = legacy(factory);
  return Boolean(old.policy) || old.check !== undefined || old.schedules.length > 0;
}

// Reads factory.json, folds in legacy ledger values, applies `change`,
// validates the whole file, and commits it. `check`, if given, gets the
// config the file would load as and throws to refuse it. Returns the save run.
export async function writeSettings(factory, change, message, check, by = "human", extra = []) {
  if (!factory.config.settingsWritable) {
    throw new ActionError(`settings come from ${factory.config.configFile}; edit that file and restart`);
  }
  const text = readFileSync(factory.config.configFile, "utf8");
  const raw = JSON.parse(text);
  const old = legacy(factory);
  if (old.policy) {
    const known = POLICY_KEYS();
    const kept = Object.entries(migratePolicy(old.policy)).filter(([key]) => known.includes(key));
    raw.policy = { ...raw.policy, ...Object.fromEntries(kept) };
  }
  if (old.check !== undefined) raw.check = old.check;
  for (const [id, saved] of old.schedules) {
    const schedule = (raw.schedules ?? []).find((entry) => entry.id === id);
    if (!schedule) continue;
    if (saved.cron !== undefined) schedule.cron = saved.cron;
    if (saved.enabled !== undefined) schedule.enabled = saved.enabled;
  }
  change(raw);
  // The page writes the new names. A file that still has an old one keeps
  // that value under the new name, and the old name is not written back.
  if (raw.policy && typeof raw.policy === "object" && !Array.isArray(raw.policy)) raw.policy = adoptPolicyKeys(raw.policy).policy;
  let applied;
  try {
    applied = applyBehaviour({ ...factory.config }, raw);
  } catch (error) {
    throw new ActionError(error.message);
  }
  check?.(applied);
  const content = `${JSON.stringify(raw, null, 2)}\n`;
  if (content === text && !extra.length) {
    // Nothing changes in the file: only drop ledger values it already has.
    await dropLegacy(factory);
    return null;
  }
  // Other files in the same commit: the scorer files a score minimum lives in.
  const files = [...(content === text ? [] : [{ path: FILE, content }]), ...extra];
  const run = await factory.saveFiles(files, message, [], by);
  factory.store.state.settings_save = run.run_id;
  await factory.store.saveState();
  return run;
}

// Related repositories ("context"), one entry at a time, so entries the
// page did not touch stay as written. Only name, path or url, and branch
// are set here: there is no place for credentials, and a URL that carries
// them is refused rather than committed. A sibling child is `child` alone.
function cleanContext(entry) {
  const name = String(entry?.name ?? "").trim();
  const path = String(entry?.path ?? "").trim();
  const url = String(entry?.url ?? "").trim();
  const branch = String(entry?.branch ?? "").trim();
  const child = String(entry?.child ?? "").trim();
  if (url && (/^https?:\/\/[^/]*@/i.test(url) || /^[a-z+]+:\/\/[^/@]*:[^/@]*@/i.test(url))) {
    throw new ActionError(`context "${name}" url carries credentials; use a local directory or the host's git credentials`);
  }
  if (child && (path || url)) throw new ActionError(`context "${name}" names a sibling child, so it has no path or url`);
  if (child) return { name, child };
  return { name, ...(path ? { path } : {}), ...(url ? { url } : {}), ...(branch ? { branch } : {}) };
}

function changeContext(raw, { add_context: add, edit_context: edit, remove_context: remove }) {
  const list = raw.context ?? [];
  const at = (name) => {
    const index = list.findIndex((entry) => entry?.name === name);
    if (index < 0) throw new ActionError(`no related repository named "${name}"`);
    return index;
  };
  if (add !== undefined) list.push(cleanContext(add));
  if (edit !== undefined) {
    const index = at(String(edit?.name ?? ""));
    const { path, url, branch, child, ...kept } = list[index];
    list[index] = { ...kept, ...cleanContext(edit.entry) };
  }
  if (remove !== undefined) list.splice(at(String(remove)), 1);
  if (list.length) raw.context = list;
  else delete raw.context;
}

const CONTEXT_KEYS = ["add_context", "edit_context", "remove_context"];

// worker_image: a string sets it, null or "" removes it (the environment or
// the default applies). applyBehaviour validates it with the rest.
export async function updateSettings(factory, body, by = "human") {
  if (body.where === "machine") return saveMachine(factory, body, by);
  const { policy, check, worker_image: image } = body;
  const context = CONTEXT_KEYS.some((key) => body[key] !== undefined);
  const changed = [...Object.keys(policy ?? {}), ...(check === undefined ? [] : ["check"]), ...(image === undefined ? [] : ["worker_image"]), ...(context ? ["context"] : [])];
  const scorerFiles = scorerChanges(factory, policy);
  return factory.writeSettings((raw) => {
    if (policy) {
      raw.policy ??= {};
      for (const key of CHOICES) if (policy[key] !== undefined) raw.policy[key] = String(policy[key]);
      for (const key of NUMBERS) if (policy[key] !== undefined) raw.policy[key] = Number(policy[key]);
      // A minimum that lives in its scorer file leaves factory.json, where
      // it would only raise the file's (scorerMinimums in parent-policy.mjs).
      for (const key of scorerFiles.keys) delete raw.policy[key];
      if (policy.usage_gate !== undefined) raw.policy.usage_gate = Boolean(policy.usage_gate);
    }
    if (check !== undefined) raw.check = String(check).trim();
    if (image === null || image === "") delete raw.worker_image;
    else if (image !== undefined) raw.worker_image = image;
    if (context) changeContext(raw, body);
  }, `Change settings: ${changed.join(", ") || "none"}`, undefined, by, scorerFiles.files);
}

// The scorer files a policy change rewrites: a score minimum from 0 to 10
// becomes the file's passingScore (the score of that label). Minimum 11 for
// safety, and a scorer the gate cannot use, stay in factory.json as before.
// The quality the page saves must still be at or above rebuild_below_quality.
function scorerChanges(factory, policy = {}) {
  const files = [];
  const keys = [];
  for (const { name, key } of SCORERS) {
    if (policy[key] === undefined) continue;
    const value = Number(policy[key]);
    if (!Number.isInteger(value) || value < 0 || value > 10) continue;
    let text;
    try {
      text = readFileSync(join(factory.config.cloneDir, scorerPath(name)), "utf8");
      files.push({ path: scorerPath(name), content: withMinimum(text, value) });
      keys.push(key);
    } catch {
      // No scorer file the gate can use: factory.json keeps the value.
    }
  }
  const now = factory.policy ?? factory.config.policy;
  const quality = policy.min_quality ?? now.min_quality;
  const rebuild = policy.rebuild_below_quality ?? now.rebuild_below_quality;
  if ((policy.min_quality !== undefined || policy.rebuild_below_quality !== undefined) && Number(rebuild) > Number(quality)) {
    throw new ActionError(`policy.rebuild_below_quality (${rebuild}) must not be above policy.min_quality (${quality}): a patch rebuilt for its quality would otherwise pass it`);
  }
  return { files, keys };
}

// Reloads factory.json and lays state/local.json over it. The workers keep
// the flows directory and the image they started with.
async function reloadConfig(factory, label = "factory.json") {
  const { flowsRel, flowsDir, entry: served, workerImageSetting: image, context } = factory.config;
  try {
    loadBehaviour(factory.config);
    factory.store.secretValues = factory.config.shipSecrets;
    if (JSON.stringify(factory.config.context) !== JSON.stringify(context)) factory.onContextChange?.();
    const saved = factory.config.workerImageSetting;
    if (saved !== image) {
      const note = saved ? `worker image set to ${saved}` : "worker image setting cleared";
      await factory.store.logDispatch({ at: new Date().toISOString(), kind: "control", note: `${note}; used after a restart`, by: "human" });
    }
    if (factory.config.flowsRel !== flowsRel) factory.log(`factory.json now names ${factory.config.flowsRel} for the workflows; restart the factory to switch`);
    Object.assign(factory.config, { flowsRel, flowsDir, entry: served });
  } catch (error) {
    factory.log(`${label} was saved but cannot be loaded: ${error.message}`);
  }
}

// A machine change takes the agent slots at once, unless the environment overrides them.
function applyAgentSlots(factory) {
  if (factory.config.maxAgentsFromEnv) return;
  factory.config.maxConcurrent = resolveMaxAgents(factory.config.policy, factory.config.env).max;
}

function assignPolicy(target, policy) {
  target.policy ??= {};
  for (const key of CHOICES) if (policy[key] !== undefined) target.policy[key] = String(policy[key]);
  for (const key of NUMBERS) if (policy[key] !== undefined) target.policy[key] = Number(policy[key]);
  if (policy.usage_gate !== undefined) target.policy.usage_gate = Boolean(policy.usage_gate);
  if (policy.sensitive_paths !== undefined) target.policy.sensitive_paths = policy.sensitive_paths;
}

function putLocal(overlay, body) {
  const next = {};
  for (const key of Object.keys(overlay ?? {})) next[key] = overlay[key];
  if (next.policy) next.policy = { ...next.policy };
  if (body.policy) assignPolicy(next, body.policy);
  if (body.check !== undefined) next.check = String(body.check).trim();
  if (body.worker_image === null || body.worker_image === "") delete next.worker_image;
  else if (body.worker_image !== undefined) next.worker_image = body.worker_image;
  return next;
}

function dropKey(overlay, dotted) {
  const next = {};
  for (const key of Object.keys(overlay ?? {})) next[key] = overlay[key];
  if (next.policy) next.policy = { ...next.policy };
  if (dotted.startsWith("policy.")) {
    delete next.policy?.[dotted.slice("policy.".length)];
    if (next.policy && !Object.keys(next.policy).length) delete next.policy;
  } else delete next[dotted];
  return next;
}

async function commitLocal(factory, next) {
  const repo = JSON.parse(readFileSync(factory.config.configFile, "utf8"));
  try {
    applyBehaviour({ ...factory.config }, mergeFactory(repo, next));
  } catch (error) {
    throw new ActionError(error.message);
  }
  writeLocalFile(factory.config.localFile, next);
  await reloadConfig(factory, "state/local.json");
  applyAgentSlots(factory);
}

// Writes the changed keys to state/local.json. No commit.
async function saveMachine(factory, body, by) {
  await commitLocal(factory, putLocal(factory.config.localOverlay, body));
  const keys = [...Object.keys(body.policy ?? {}), ...["check", "worker_image"].filter((key) => body[key] !== undefined)];
  await factory.store.logDispatch({ at: new Date().toISOString(), kind: "control", by, note: `changed this machine's settings: ${keys.join(", ") || "none"}` });
  return null;
}

// Drops one overlay key so the repository value applies. No commit.
export async function resetLocal(factory, key, by = "human") {
  await commitLocal(factory, dropKey(factory.config.localOverlay, String(key ?? "")));
  await factory.store.logDispatch({ at: new Date().toISOString(), kind: "control", by, note: `reset ${String(key ?? "")} on this machine to the repository value` });
}

// Where each overlay key sits, and which of them loosen landing.
export function localStatus(factory) {
  // A score minimum from a scorer file can only be raised on this machine,
  // so a lower value here loosens nothing.
  const scorers = factory.policyGate?.().scorers ?? {};
  const effective = { ...factory.config.policy };
  for (const { name, key } of SCORERS) if (scorers[name] && !scorers[name].error && factory.config.repoPolicy) effective[key] = Math.max(effective[key], factory.config.repoPolicy[key]);
  return {
    overrides: overlayKeys(factory.config.localOverlay),
    loose: factory.config.repoPolicy ? looseLanding(factory.config.repoPolicy, effective) : [],
  };
}

// After a save lands: reload factory.json when it changed, then the overlay,
// and drop the legacy ledger values once a settings write landed.
export async function settingsSaved(factory, entry, ok) {
  if (ok && (entry.files ?? []).includes(FILE)) {
    try {
      applyBehaviour({ ...factory.config }, JSON.parse(readFileSync(factory.config.configFile, "utf8")));
    } catch (error) {
      factory.log(`factory.json was saved but cannot be loaded: ${error.message}`);
    }
    await reloadConfig(factory);
  }
  if (entry.run_id !== factory.store.state.settings_save) return;
  delete factory.store.state.settings_save;
  if (ok) await dropLegacy(factory);
  else await factory.store.saveState();
}

async function dropLegacy(factory) {
  delete factory.store.state.policy;
  delete factory.store.state.check;
  for (const saved of Object.values(factory.store.state.schedules ?? {})) {
    delete saved.cron;
    delete saved.enabled;
  }
  await factory.store.saveState();
}
