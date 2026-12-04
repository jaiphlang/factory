// Reads the factory into the plain state the scheduler decides on
// (scheduler.mjs). Gathering only reads; the scheduler never sees the factory.

import { laneHeld, syncHoldText } from "./lane.mjs";

const STAGE_OF = { queued: "triage", ready: "build", built: "review" };

// issues: oldest first. Options: `ready` (a check command is set), `allowed`
// (the capacity gate's answer; by default open when the gate is off or open),
// `integrate` (the batch Integrate would take), `skip` (starts that failed
// this tick), `now` (milliseconds).
export function gatherState(factory, issues, { ready = true, allowed = null, integrate = null, skip = [], now = Date.now() } = {}) {
  const usage = factory.usage?.(now) ?? {};
  const budget = factory.budget?.() ?? {};
  const left = Number.isFinite(budget.limit) && Number.isFinite(budget.used) ? budget.limit - budget.used : budget.exhausted ? 0 : Infinity;
  const full = {};
  for (const issue of issues) {
    const stage = STAGE_OF[issue.state];
    const text = stage ? factory.tierFull?.(factory.workTier?.(stage, issue), now) : "";
    if (text) full[issue.id] = text;
  }
  const schedules = [];
  const current = factory.dueSchedules?.size ? factory.schedules?.() ?? [] : [];
  for (const due of factory.dueSchedules?.values() ?? []) {
    const entry = current.find((item) => item.id === due.id);
    if (entry?.enabled && !entry.running) {
      schedules.push({ id: entry.id });
      const text = factory.tierFull?.(factory.workTier?.("schedule", null), now);
      if (text) full[`schedule:${entry.id}`] = text;
    }
  }
  const state = {
    issues,
    active: factory.store?.state?.active ?? [],
    workers: { agent: factory.workers?.up?.("agent") ?? true, host: factory.workers?.up?.("host") ?? true },
    paused: Boolean(factory.paused),
    updating: Boolean(factory.updateHeld),
    flowsChanged: Boolean(factory.flowsChanged),
    setup: ready,
    syncHeld: laneHeld(factory) ? syncHoldText(factory) : "",
    capacity: { allowed: allowed ?? !["holding", "unknown"].includes(usage.state), holding: usage.state === "holding", why: usage.last?.why ?? "" },
    budget: { left },
    full,
    // Found by refuseSubmittedPatches before the tick schedules (submit.mjs).
    refused: issues.filter((issue) => issue.state === "queued" && issue.type === "patch" && factory.refusedPatches?.has(issue.id)).map((issue) => issue.id),
    integrate: integrate?.length ? integrate.map((issue) => issue.id) : null,
    schedules,
    skip,
  };
  const policy = { slots: factory.config?.maxConcurrent, builds: factory.policy?.max_parallel_builds, rotation: factory.rotation ?? 0 };
  return { state, policy };
}
