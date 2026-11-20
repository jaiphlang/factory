// Settings are the repository's .jaiph/factory/factory.json, one to one. The
// Settings and Schedules pages change that file: each change is validated
// as a whole file, committed to the factory's clone through the save path,
// and loaded again once it lands. Nothing is kept on the side.
//
// Older factories kept page changes in the ledger (state.policy,
// state.check, a schedule's cron and on/off). Those are folded into the
// first write and dropped once it lands.

import { readFileSync } from "node:fs";

import { ActionError } from "../core/errors.mjs";
import { POLICY_KEYS, applyBehaviour, loadBehaviour, migratePolicy } from "../workspace/index.mjs";

const FILE = ".jaiph/factory/factory.json";
const NUMBERS = ["max_parallel_builds", "max_runs_per_day", "auto_merge_max_lines", "max_review_fixes", "risk_threshold"];
const CHOICES = ["proposals", "auto_merge"];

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
// validates the whole file, and commits it. Returns the save run.
export async function writeSettings(factory, change, message) {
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
  try {
    applyBehaviour({ ...factory.config }, raw);
  } catch (error) {
    throw new ActionError(error.message);
  }
  const content = `${JSON.stringify(raw, null, 2)}\n`;
  if (content === text) {
    // Nothing changes in the file: only drop ledger values it already has.
    dropLegacy(factory);
    return null;
  }
  const run = await factory.saveFiles([{ path: FILE, content }], message);
  factory.store.state.settings_save = run.run_id;
  factory.store.saveState();
  return run;
}

// worker_image: a string sets it, null or "" removes it (the environment or
// the default applies). applyBehaviour validates it with the rest.
export function updateSettings(factory, { policy, check, worker_image: image }) {
  const changed = [...Object.keys(policy ?? {}), ...(check === undefined ? [] : ["check"]), ...(image === undefined ? [] : ["worker_image"])];
  return factory.writeSettings((raw) => {
    if (policy) {
      raw.policy ??= {};
      for (const key of CHOICES) if (policy[key] !== undefined) raw.policy[key] = String(policy[key]);
      for (const key of NUMBERS) if (policy[key] !== undefined) raw.policy[key] = Number(policy[key]);
      if (policy.usage_gate !== undefined) raw.policy.usage_gate = Boolean(policy.usage_gate);
    }
    if (check !== undefined) raw.check = String(check).trim();
    if (image === null || image === "") delete raw.worker_image;
    else if (image !== undefined) raw.worker_image = image;
  }, `Change settings: ${changed.join(", ") || "none"}`);
}

export function updateSchedule(factory, id, { enabled, cron }) {
  if (!factory.config.schedules.some((schedule) => schedule.id === id)) throw new ActionError(`unknown schedule: ${id}`);
  return factory.writeSettings((raw) => {
    const schedule = (raw.schedules ?? []).find((entry) => entry.id === id);
    if (!schedule) throw new ActionError(`schedule ${id} is not in factory.json`);
    if (cron !== undefined) schedule.cron = String(cron);
    if (enabled !== undefined) schedule.enabled = Boolean(enabled);
  }, `Change the ${id} schedule`);
}

// After a save lands: reload factory.json when it changed, and drop the
// legacy ledger values once a settings write (which folded them in) landed.
export function settingsSaved(factory, entry, ok) {
  if (ok && (entry.files ?? []).includes(FILE)) {
    const { flowsRel, flowsDir, entry: served, workerImageSetting: image } = factory.config;
    try {
      applyBehaviour({ ...factory.config }, JSON.parse(readFileSync(factory.config.configFile, "utf8")));
      loadBehaviour(factory.config);
      // The running workers keep their image; Settings offers the restart.
      const saved = factory.config.workerImageSetting;
      if (saved !== image) {
        const note = saved ? `worker image set to ${saved}` : "worker image setting cleared";
        factory.store.logDispatch({ at: new Date().toISOString(), kind: "control", note: `${note}; used after a restart`, by: entry.by ?? "human" });
      }
      // The workers serve the directory they started with; switch on restart.
      if (factory.config.flowsRel !== flowsRel) factory.log(`factory.json now names ${factory.config.flowsRel} for the workflows; restart the factory to switch`);
      Object.assign(factory.config, { flowsRel, flowsDir, entry: served });
    } catch (error) {
      factory.log(`factory.json was saved but cannot be loaded: ${error.message}`);
    }
  }
  if (entry.run_id !== factory.store.state.settings_save) return;
  delete factory.store.state.settings_save;
  if (ok) dropLegacy(factory);
  else factory.store.saveState();
}

function dropLegacy(factory) {
  delete factory.store.state.policy;
  delete factory.store.state.check;
  for (const saved of Object.values(factory.store.state.schedules ?? {})) {
    delete saved.cron;
    delete saved.enabled;
  }
  factory.store.saveState();
}
