// The capacity gate. Before agent work starts, the factory asks the
// workflows whether any agent can take it: the `capacity` def reads each
// agent's usage on the host and agents.jh decides. The factory holds the
// line while the answer is no, and passes the readings on to every agent
// def, which picks its own agent with them. Runs in flight are left to
// finish. The factory itself knows no models, backends or thresholds.

import { clip } from "../core/text.mjs";

const PROBE_EVERY_MS = 10 * 60 * 1000;
const PROBE_FRESH_MS = 15 * 60 * 1000;
// While agents work or wait to start, a reading older than this is refreshed
// in the background, so the gate and the page never run on a stale one.
const REFRESH_MS = 5 * 60 * 1000;

// The names (never the values) of the agent credentials the workers get,
// so the workflows can tell that an API key stands in for a stored login.
export function credentials(factory) {
  return factory.workers.agentCredentials().join(" ");
}

export function usage(factory, now = Date.now()) {
  const { usage_gate: enabled } = factory.policy;
  const last = factory.store.state.usage;
  const age = last ? now - Date.parse(last.at) : Infinity;
  const probing = factory.store.state.active.some((entry) => entry.def === "capacity");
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

// What the agent defs get as `readings`: the last readings while the gate
// is on, or "" so each tier uses the first agent in agents.jh.
export function readingsArg(factory) {
  const last = factory.store.state.usage;
  return factory.policy.usage_gate && last?.readings ? JSON.stringify(last.readings) : "";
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
// the workflows can move the work to an agent that still has room.
export function capacityExhausted(factory, detail) {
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
