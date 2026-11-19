// The Claude usage gate. Before agent work starts, the factory reads how much
// of the subscription is used and holds the line above the threshold. Runs
// in flight are left to finish. With policy.fallback "cursor", held work
// continues on the Cursor worker instead, until Claude has room again or
// Cursor reports a limit of its own.

import { clip } from "../core/text.mjs";
import { USAGE_LIMIT } from "../core/limits.mjs";

const PROBE_EVERY_MS = 10 * 60 * 1000;
const PROBE_FRESH_MS = 15 * 60 * 1000;
// While agents work or wait to start, a reading older than this is refreshed
// in the background, so the gate and the page never run on a stale one.
const REFRESH_MS = 5 * 60 * 1000;
// Cursor has no usage command. After a run reports a Cursor limit, Cursor is
// left alone this long, then tried again.
const CURSOR_PAUSE_MS = 30 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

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

// Starts a probe when the gate is on, none is running, and the reading is
// older than REFRESH_MS. Does not wait for the result.
export async function refreshUsage(factory, now = Date.now()) {
  const usage = factory.usage(now);
  if (usage.state === "off" || usage.probing) return;
  if (usage.last && now - Date.parse(usage.last.at) < REFRESH_MS) return;
  try {
    await factory.dispatch("claude_usage", {}, { by: "factory" });
  } catch (error) {
    // A busy worker is not a reason to hold other work; the next tick retries.
    if (error.constructor.name !== "WorkerBusy") factory.log(`usage refresh: ${error.message}`);
  }
}

// Where agent work may start: "claude", "cursor" while Claude is held and
// the fallback can take it, or false to hold. Starts a Claude probe when
// one is due, so the factory returns to Claude as soon as it has room.
export async function usageAllows(factory, now = Date.now()) {
  const usage = factory.usage(now);
  if (usage.state === "off") return "claude";
  if (usage.state === "open") {
    await factory.refreshUsage(now);
    return "claude";
  }
  const due = !usage.last || now - Date.parse(usage.last.at) >= PROBE_EVERY_MS;
  if (due && !usage.probing) await factory.dispatch("claude_usage", {}, { by: "factory" });
  if (!["ready", "in_use"].includes(factory.fallback(now).state)) return false;
  try {
    await factory.workers.startFallback();
  } catch (error) {
    noteCursor(factory, { at: new Date(now).toISOString(), ok: false, limited: false, detail: `the Cursor worker did not start: ${error.message}` });
    return false;
  }
  return "cursor";
}

// The fallback as the page shows it. state: "off", "unavailable" (no Cursor
// login), "paused" (after a Cursor limit), "in_use" (taking Claude's work),
// or "ready" (on standby).
export function fallback(factory, now = Date.now()) {
  const enabled = factory.policy.fallback === "cursor";
  const cursor = factory.store.state.cursor ?? {};
  const runs = (cursor.runs ?? []).filter((at) => now - Date.parse(at) < DAY_MS).length;
  const resumeAt = cursor.limited ? Date.parse(cursor.at) + CURSOR_PAUSE_MS : 0;
  const login = factory.workers.cursorLogin();
  let state = "ready";
  if (!enabled) state = "off";
  else if (!login.ok) state = "unavailable";
  else if (now < resumeAt) state = "paused";
  else if (factory.backend === "cursor" && factory.usage(now).state !== "open") state = "in_use";
  return {
    enabled,
    state,
    detail: state === "unavailable" ? login.detail : cursor.detail ?? "",
    // Shown even while off, so a missing key is visible before it matters.
    login_ok: login.ok,
    login_detail: login.detail,
    resume_at: state === "paused" ? new Date(resumeAt).toISOString() : null,
    runs_24h: runs,
    last_at: cursor.at ?? null,
    models: factory.policy.fallback_models,
  };
}

// Triage picks "sonnet" or "opus"; Cursor gets the names the owner mapped
// them to, or "" so Cursor picks its own default.
export function cursorArgs(factory, args) {
  if (!("model" in args)) return args;
  return { ...args, model: factory.policy.fallback_models[args.model] ?? "" };
}

export function countCursorRun(factory, now = Date.now()) {
  const cursor = factory.store.state.cursor ?? {};
  const runs = (cursor.runs ?? []).filter((at) => now - Date.parse(at) < DAY_MS);
  factory.store.state.cursor = { ...cursor, runs: [...runs, new Date(now).toISOString()] };
  factory.store.saveState();
}

// Records how a Cursor run ended. A limit pauses the fallback for a while.
export function settleCursor(factory, status, text) {
  const limited = status !== "succeeded" && USAGE_LIMIT.test(text ?? "");
  if (status !== "succeeded" && !limited) return;
  noteCursor(factory, { at: new Date().toISOString(), ok: !limited, limited, detail: limited ? clip(text, 300) : "" });
  if (limited) factory.log("Cursor reported a usage limit; pausing the fallback for 30 minutes");
}

function noteCursor(factory, record) {
  factory.store.state.cursor = { ...(factory.store.state.cursor ?? {}), ...record };
  factory.store.saveState();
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
