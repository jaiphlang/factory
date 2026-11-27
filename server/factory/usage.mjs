// The capacity gate. Before agent work starts, the factory asks the
// workflows whether any agent can take it: the `capacity` def reads each
// agent's usage on the host and agents.jh decides. The factory holds the
// line while the answer is no, and passes the readings on to every agent
// def, which picks its own agent with them. Runs in flight are left to
// finish. The factory itself knows no models, backends or thresholds.
//
// The readings a stage gets are, per provider, what the capacity def read
// ({logged_in, quota: {session, week}, …}) plus what only the factory
// knows: `out_of_quota`, true while a prompt of that provider failed on a
// usage limit in the last OUT_OF_QUOTA_MS and none of its prompts has
// succeeded since, and `spend`, its prompt minutes per stage today and
// this week (spend.mjs).

import { clip } from "../core/text.mjs";
import { runKey } from "./run-dir.mjs";
import { lastSucceeded, spend } from "./spend.mjs";
import { riskTier } from "./agent-policy.mjs";

const PROBE_EVERY_MS = 10 * 60 * 1000;
const PROBE_FRESH_MS = 15 * 60 * 1000;
// While agents work or wait to start, a reading older than this is refreshed
// in the background, so the gate and the page never run on a stale one.
const REFRESH_MS = 5 * 60 * 1000;
// How long a provider whose prompt failed on a usage limit counts as out of
// quota, unless one of its prompts succeeds first.
export const OUT_OF_QUOTA_MS = 30 * 60 * 1000;

// The names (never the values) of the agent credentials the workers get,
// so the workflows can tell that an API key stands in for a stored login.
export function credentials(factory) {
  return factory.workers.agentCredentials().join(" ");
}

// The providers out of quota now: { <provider>: since (ISO) }. A mark
// ends after OUT_OF_QUOTA_MS, or once a prompt of that provider succeeded
// after it (spend.mjs reads that from the journals).
export function outOfQuota(factory, now = Date.now()) {
  const marks = factory.store.state.out_of_quota ?? {};
  const ok = Object.keys(marks).length ? lastSucceeded(factory, now) : {};
  return Object.fromEntries(Object.entries(marks).filter(([provider, at]) => now - Date.parse(at) < OUT_OF_QUOTA_MS && !((ok[provider] ?? -Infinity) > Date.parse(at))));
}

// While an agent the capacity check chose for a tier is out of quota, the
// gate holds: the reading did not see what the failed prompt did.
function quotaHold(factory, last, now) {
  const out = outOfQuota(factory, now);
  const chosen = new Set(Object.values(last?.tiers ?? {}).map((agent) => String(agent).split(":")[0]).filter(Boolean));
  const names = [...chosen].filter((provider) => out[provider]);
  return names.map((provider) => `${provider[0].toUpperCase()}${provider.slice(1)} is out of quota`).join("; ");
}

// The tier a piece of work runs on, as agents.jh chooses it: triage and
// audits on quick, a build by its risk, a workflow edit on deep. null for
// work the gate does not hold by tier (a review crosses to whichever tier
// has room; Integrate calls an agent only for a conflict).
export function workTier(factory, stage, issue) {
  if (stage === "triage" || stage === "schedule") return "quick";
  if (stage === "build") return issue?.type === "flows" ? "deep" : riskTier(factory, issue);
  return null;
}

// Why work on `tier` waits while the gate is open: the capacity check
// found no agent with room in that tier (a full deep tier holds high-risk
// builds while quick work goes on). "" when the tier has room or the gate
// does not say.
export function tierFull(factory, tier, now = Date.now()) {
  if (!tier) return "";
  const usage = factory.usage(now);
  const tiers = usage.last?.tiers ?? {};
  if (usage.state !== "open" || !(tier in tiers) || tiers[tier]) return "";
  return `no ${tier} agent has room${usage.last?.why ? ` (${usage.last.why})` : ""}`;
}

export function usage(factory, now = Date.now()) {
  const { usage_gate: enabled } = factory.policy;
  let last = factory.store.state.usage;
  const age = last ? now - Date.parse(last.at) : Infinity;
  const probing = factory.store.state.active.some((entry) => entry.def === "capacity");
  const hold = enabled && last?.ok ? quotaHold(factory, last, now) : "";
  if (hold) last = { ...last, ok: false, why: hold };
  let state = "open";
  if (!enabled) state = "off";
  else if (!last || (last.ok && age >= PROBE_FRESH_MS)) state = "unknown";
  else if (!last.ok) state = "holding";
  return {
    enabled,
    state,
    probing,
    last,
    next_check_at: last && state === "holding" && !last.stale ? new Date(Date.parse(last.at) + PROBE_EVERY_MS).toISOString() : null,
  };
}

// The readings with what the factory adds per provider: out_of_quota and spend.
export function fullReadings(factory, readings, now = Date.now()) {
  const out = outOfQuota(factory, now);
  const spent = spend(factory, now);
  const full = {};
  for (const [provider, reading] of Object.entries(readings ?? {})) {
    full[provider] = { ...reading, out_of_quota: Boolean(out[provider]), spend: spent[provider] ?? {} };
  }
  return full;
}

// What the agent defs get as `readings`: the last readings with
// out_of_quota and spend while the gate is on, or "" so each tier uses the
// first agent in agents.jh.
export function readingsArg(factory, now = Date.now()) {
  const last = factory.store.state.usage;
  return factory.policy.usage_gate && last?.readings ? JSON.stringify(fullReadings(factory, last.readings, now)) : "";
}

// The provider of the last prompt of run `runId` when that prompt failed,
// from its journal; "" when it cannot tell.
export function failedPromptProvider(factory, runId) {
  let events = [];
  try {
    const key = runId ? runKey(factory, runId, null) : null;
    events = (key && factory.runs.journal(key)?.events) || [];
  } catch {
    return "";
  }
  const end = events.filter((event) => event.type === "PROMPT_END").at(-1);
  return end && end.status !== 0 ? String(end.backend ?? "") : "";
}

// Marks `provider` out of quota from now (outOfQuota).
export function markOutOfQuota(factory, provider, at = new Date().toISOString()) {
  if (!provider) return;
  factory.store.state.out_of_quota = { ...(factory.store.state.out_of_quota ?? {}), [provider]: at };
  factory.store.saveState();
}

function probe(factory, by) {
  return factory.dispatch("capacity", { credentials: credentials(factory) }, { by });
}

// Starts a probe when the gate is on, none is running, and the reading is
// older than REFRESH_MS. Does not wait for the result.
export async function refreshUsage(factory, now = Date.now()) {
  const usage = factory.usage(now);
  if (usage.state === "off" || usage.probing || !factory.needsDef("capacity")) return;
  if (usage.last && now - Date.parse(usage.last.at) < REFRESH_MS) return;
  try {
    await probe(factory, "factory");
  } catch (error) {
    // A busy worker is not a reason to hold other work; the next tick retries.
    if (error.constructor.name !== "WorkerBusy") factory.log(`capacity refresh: ${error.message}`);
  }
}

// True when agent work may start. Otherwise starts a probe when one is due.
export async function usageAllows(factory, now = Date.now()) {
  const usage = factory.usage(now);
  if (usage.state === "off") return true;
  if (usage.state === "open") {
    await factory.refreshUsage(now);
    return true;
  }
  const due = !usage.last || usage.last.stale || now - Date.parse(usage.last.at) >= PROBE_EVERY_MS;
  // Without the capacity def the gate stays shut, and the status says why.
  if (due && !usage.probing && factory.needsDef("capacity")) await probe(factory, "factory");
  return false;
}

// Starts a capacity check now, for the "Check now" button.
export function checkCapacity(factory) {
  return probe(factory, "human");
}

// A run stopped on a usage limit: hold, and read capacity again at once, so
// the workflows can move the work to an agent that still has room. When
// the run's last prompt failed (not a stage that refused to start for want
// of capacity, which ran none), its provider is out of quota. settle.mjs
// calls this as "<stage> of <issue id> stopped on a usage limit…".
export function capacityExhausted(factory, detail, now = Date.now()) {
  const id = /\bof (\S+) stopped on a usage limit/.exec(String(detail))?.[1];
  const issue = id ? factory.store.getIssue?.(id) : null;
  markOutOfQuota(factory, failedPromptProvider(factory, issue?.runs?.at(-1)?.run_id), new Date(now).toISOString());
  const last = factory.store.state.usage ?? {};
  factory.store.state.usage = { ...last, at: new Date().toISOString(), ok: false, stale: true, why: detail };
  factory.store.saveState();
}

export function settleUsage(factory, run, status, text) {
  const record = { at: new Date().toISOString(), ok: false, why: "", tiers: {}, readings: null };
  try {
    if (status !== "succeeded") throw new Error(clip(text, 400) || `capacity check ${status}`);
    const result = factory.parseResult(run);
    record.ok = result.ok === true;
    record.why = String(result.why ?? "");
    record.tiers = result.tiers && typeof result.tiers === "object" ? result.tiers : {};
    record.readings = result.readings ?? null;
  } catch (error) {
    // Fail closed: when capacity cannot be read, do not start agent work.
    record.why = `Could not read agent capacity: ${error.message}`;
  }
  const before = factory.store.state.usage;
  factory.store.state.usage = record;
  factory.store.saveState();
  if (!before || before.ok !== record.ok || before.stale) {
    const tiers = Object.entries(record.tiers).map(([tier, agent]) => `${tier} on ${agent || "none"}`).join(", ");
    factory.log(record.ok ? `agents have capacity: ${tiers}` : `holding agent work: ${record.why}`);
  }
}
