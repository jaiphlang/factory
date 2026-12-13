// The capacity gate. Before agent work starts, the factory asks the
// workflows whether any agent can take it: the `capacity` def reads each
// agent's usage on the host and agents.jh decides. The factory holds the
// line while the answer is no, and passes the readings on to every agent
// def, which picks its own agent with them. Runs in flight are left to
// finish. The factory itself knows no models, backends or thresholds.
//
// The readings a stage gets are, per provider, what the capacity def read
// ({logged_in, quota: {session, week}, …}) plus what only the factory
// knows: `out_of_quota`, true from a prompt of that provider failing on a
// usage limit until one of its prompts succeeds, and `spend`, its prompt
// minutes per stage today and this week (spend.mjs). While a provider is out,
// one small probe (agent_ping) is sent to it every OUT_OF_QUOTA_MS, rather
// than letting every waiting run find out at once.

import { clip, hitUsageLimit } from "../core/text.mjs";
import { runKey } from "./run-dir.mjs";
import { lastSucceeded, spend } from "./spend.mjs";
import { safetyTier } from "./agent-policy.mjs";

const PROBE_EVERY_MS = 10 * 60 * 1000;
const PROBE_FRESH_MS = 15 * 60 * 1000;
// While agents work or wait to start, a reading older than this is refreshed
// in the background, so the gate and the page never run on a stale one.
const REFRESH_MS = 5 * 60 * 1000;
// How often a provider out of quota is probed with one agent_ping.
export const OUT_OF_QUOTA_MS = 30 * 60 * 1000;

// The names (never the values) of the agent credentials the workers get,
// so the workflows can tell that an API key stands in for a stored login.
export function credentials(factory) {
  return factory.workers.agentCredentials().join(" ");
}

// The providers out of quota now: { <provider>: since (ISO) }. A mark ends
// once a prompt of that provider succeeded after it (spend.mjs reads that
// from the journals), such as the probe's (probeQuota); never by time alone.
export function outOfQuota(factory, now = Date.now()) {
  const marks = factory.store.state.out_of_quota ?? {};
  const ok = Object.keys(marks).length ? lastSucceeded(factory, now) : {};
  return Object.fromEntries(Object.entries(marks).filter(([provider, at]) => !((ok[provider] ?? -Infinity) > Date.parse(at))));
}

// Sends one agent_ping to a provider that has been out of quota for
// OUT_OF_QUOTA_MS since its mark or its last probe, steered to it by marking
// every other provider out in that ping's readings. One probe at a time.
export async function probeQuota(factory, now = Date.now()) {
  const out = outOfQuota(factory, now);
  const state = factory.store.state;
  if (!Object.keys(out).length || state.active.some((entry) => entry.def === "agent_ping") || !factory.needsDef("agent_ping")) return;
  const probes = state.quota_probes ?? {};
  const due = Object.keys(out).find((provider) => now - Math.max(Date.parse(out[provider]), Date.parse(probes[provider] ?? 0) || 0) >= OUT_OF_QUOTA_MS);
  if (!due) return;
  const readings = fullReadings(factory, state.usage?.readings, now);
  for (const provider of Object.keys(readings)) readings[provider] = { ...readings[provider], out_of_quota: provider !== due };
  state.quota_probes = { ...probes, [due]: new Date(now).toISOString() };
  await factory.store.saveState();
  try {
    await factory.dispatch("agent_ping", { readings: JSON.stringify(readings) }, { by: "factory", probe: due });
    factory.log(`${due} is out of quota; probing it with one ping`);
  } catch (error) {
    if (error.constructor.name !== "WorkerBusy") factory.log(`quota probe: ${error.message}`);
  }
}

// A probe ended: success ends the mark, a usage limit renews it.
export async function settleQuotaProbe(factory, entry, status, text) {
  const provider = entry.probe;
  const marks = { ...(factory.store.state.out_of_quota ?? {}) };
  if (status === "succeeded") {
    delete marks[provider];
    factory.log(`${provider} answered the quota probe; it takes work again`);
  } else if (hitUsageLimit(text)) {
    marks[provider] = new Date().toISOString();
  }
  factory.store.state.out_of_quota = marks;
  await factory.store.saveState();
}

// The capacity check reads usage on the host and does not see what a failed
// prompt did, so it can still choose a provider that is out of quota. That
// agent is taken off its tier here: work on that tier waits (tierFull) while
// the other tiers go on, and the gate holds only when no tier has an agent
// left. null when no chosen agent is out.
function withoutOutOfQuota(factory, last, now) {
  const out = outOfQuota(factory, now);
  const tiers = { ...(last?.tiers ?? {}) };
  const names = new Set();
  for (const [tier, agent] of Object.entries(tiers)) {
    const provider = String(agent).split(":")[0];
    if (!provider || !out[provider]) continue;
    tiers[tier] = "";
    names.add(provider);
  }
  if (!names.size) return null;
  const why = [...names].map((provider) => `${provider[0].toUpperCase()}${provider.slice(1)} is out of quota`).join("; ");
  return { ...last, ok: Object.values(tiers).some(Boolean), tiers, why };
}

// The tier a piece of work runs on, as agents.jh chooses it: triage and
// audits on quick, a build by its safety, a workflow edit on deep. null for
// work the gate does not hold by tier (a review crosses to whichever tier
// has room; Integrate calls an agent only for a conflict).
export function workTier(factory, stage, issue) {
  if (stage === "triage" || stage === "schedule") return "quick";
  if (stage === "build") return issue?.type === "flows" ? "deep" : safetyTier(factory, issue);
  return null;
}

// Why work on `tier` waits while the gate is open: the capacity check
// found no agent with room in that tier (a full deep tier holds low-safety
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
  const probing = factory.store.state.active.some((entry) => isCapacityDef(entry.def));
  if (enabled && last?.ok) last = withoutOutOfQuota(factory, last, now) ?? last;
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
export async function markOutOfQuota(factory, provider, at = new Date().toISOString()) {
  if (!provider) return;
  factory.store.state.out_of_quota = { ...(factory.store.state.out_of_quota ?? {}), [provider]: at };
  await factory.store.saveState();
}

// The def a probe calls: capacity_quota (which also gets the out-of-quota
// marks) when the workflows export it, else the older capacity. A def not
// read yet counts as absent, so the required one is the safe default.
function capacityDef(factory) {
  return "capacity_quota" in (factory.defParams ?? {}) ? "capacity_quota" : "capacity";
}

const isCapacityDef = (def) => def === "capacity" || def === "capacity_quota";

// capacity is required, so needsDef on it covers workflows with either def.
async function probe(factory, by) {
  const def = capacityDef(factory);
  const args = { credentials: credentials(factory) };
  if (def === "capacity_quota") args.out_of_quota = JSON.stringify(outOfQuota(factory));
  return factory.dispatch(def, args, { by });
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
  await factory.probeQuota?.(now);
  const due = !usage.last || usage.last.stale || now - Date.parse(usage.last.at) >= PROBE_EVERY_MS;
  // Without the capacity def the gate stays shut, and the status says why.
  if (due && !usage.probing && factory.needsDef("capacity")) await probe(factory, "factory");
  return false;
}

// Starts a capacity check now, for the "Check now" button.
export function checkCapacity(factory, by = "human") {
  return probe(factory, by);
}

// A run stopped on a usage limit: hold, and read capacity again at once, so
// the workflows can move the work to an agent that still has room. When
// the run's last prompt failed (not a stage that refused to start for want
// of capacity, which ran none), its provider is out of quota. settle.mjs
// calls this as "<stage> of <issue id> stopped on a usage limit…".
export async function capacityExhausted(factory, detail, now = Date.now()) {
  const id = /\bof (\S+) stopped on a usage limit/.exec(String(detail))?.[1];
  const issue = id ? factory.store.getIssue?.(id) : null;
  await markOutOfQuota(factory, failedPromptProvider(factory, issue?.runs?.at(-1)?.run_id), new Date(now).toISOString());
  const last = factory.store.state.usage ?? {};
  factory.store.state.usage = { ...last, at: new Date().toISOString(), ok: false, stale: true, why: detail };
  await factory.store.saveState();
}

export async function settleUsage(factory, run, status, text) {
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
    // A check that never finished (a restart mid-run, a cancel) read
    // nothing: the gate stays shut but checks again at once, not in
    // PROBE_EVERY_MS, or a restart at the wrong moment idles every agent.
    if (status === "interrupted" || status === "cancelled") record.stale = true;
  }
  const before = factory.store.state.usage;
  factory.store.state.usage = record;
  await factory.store.saveState();
  if (!before || before.ok !== record.ok || before.stale) {
    const tiers = Object.entries(record.tiers).map(([tier, agent]) => `${tier} on ${agent || "none"}`).join(", ");
    factory.log(record.ok ? `agents have capacity: ${tiers}` : `holding agent work: ${record.why}`);
  }
}
