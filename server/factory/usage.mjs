// The Claude usage gate. Before agent work starts, the factory reads how much
// of the subscription is used and holds the line above the threshold. Runs
// in flight are left to finish.

import { clip } from "../core/text.mjs";

const PROBE_EVERY_MS = 10 * 60 * 1000;
const PROBE_FRESH_MS = 15 * 60 * 1000;

export function usage(factory, now = Date.now()) {
  const { usage_gate: enabled, usage_threshold: threshold } = factory.policy;
  const last = factory.store.state.usage;
  const age = last ? now - Date.parse(last.at) : Infinity;
  const probing = factory.store.state.active.some((entry) => entry.def === "claude_usage");
  let state = "open";
  if (!enabled) state = "off";
  else if (!last || (last.ok && age >= PROBE_FRESH_MS)) state = "unknown";
  else if (!last.ok) state = "holding";
  return {
    enabled,
    threshold,
    state,
    probing,
    last,
    next_check_at: last && state === "holding" ? new Date(Date.parse(last.at) + PROBE_EVERY_MS).toISOString() : null,
  };
}

// True when agent work may start. Otherwise starts a probe when one is due.
export async function usageAllows(factory, now = Date.now()) {
  const usage = factory.usage(now);
  if (usage.state === "off" || usage.state === "open") return true;
  const due = !usage.last || now - Date.parse(usage.last.at) >= PROBE_EVERY_MS;
  if (due && !usage.probing) await factory.dispatch("claude_usage", {}, { by: "factory" });
  return false;
}

export function settleUsage(factory, run, status, text) {
  const { usage_threshold: threshold } = factory.policy;
  const record = { at: new Date().toISOString(), ok: false, session: null, week: null, resets: "", detail: "" };
  try {
    if (status !== "succeeded") throw new Error(clip(text, 400) || `probe ${status}`);
    const result = factory.parseResult(run);
    record.session = Number(result.session);
    record.week = result.week === null || result.week === undefined ? null : Number(result.week);
    record.resets = String(result.session_resets ?? "");
    const over = [];
    if (record.session > threshold) over.push(`session ${record.session}%`);
    if (record.week !== null && record.week > threshold) over.push(`week ${record.week}%`);
    record.ok = over.length === 0;
    record.detail = record.ok ? "" : `${over.join(", ")} used; the threshold is ${threshold}%`;
  } catch (error) {
    // Fail closed: when usage cannot be read, do not start agent work.
    record.detail = `Could not read Claude usage: ${error.message}`;
  }
  const before = factory.store.state.usage;
  factory.store.state.usage = record;
  factory.store.saveState();
  if (!before || before.ok !== record.ok) {
    factory.log(record.ok ? `Claude usage ok (session ${record.session}%)` : `holding agent work: ${record.detail}`);
  }
}
