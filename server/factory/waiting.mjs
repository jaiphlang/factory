// One waiting reason per issue: what it waits for, and which kind that is
// (blocked, slot, lane, capacity). The scheduler decides it (scheduler.mjs):
// this file reads its answer, writes it onto the issues and counts it. The
// text is rewritten in place; waiting adds no history line per tick.

import { schedule } from "./scheduler.mjs";
import { gatherState } from "./schedule/state.mjs";

// The scheduler's waits for `issues` (oldest first), as { id: { kind, text } },
// and a wait cycle if the issues hold one.
export function waitsOf(factory, issues) {
  const { state, policy } = gatherState(factory, issues);
  const { waits, cycle } = schedule(state, policy, Date.now());
  return { cycle, waits: Object.fromEntries(Object.entries(waits).map(([id, wait]) => [id, { kind: wait.kind, text: wait.reason, on: wait.on, rule: wait.rule }])) };
}

// The invariant guard: a cycle cannot form (graph.mjs refuses every edge
// that would close one), so this only watches. One loud log line and one
// warning notice (status.wait_cycle) when one shows up; nothing more until
// it is gone and another appears. It does not break the cycle.
export function checkWaitGraph(factory, cycle) {
  const key = cycle ? cycle.join(" > ") : "";
  if (key === (factory.waitCycleKey ?? "")) return;
  factory.waitCycleKey = key;
  factory.waitCycle = "";
  if (!cycle) return;
  factory.log(`WAIT CYCLE: ${cycle.join(" waits for ")}; none of them can start`);
  factory.waitCycle = `${[...new Set(cycle)].join(", ")} wait for each other, so none of them can start. Remove one of the dependencies or reject one of the issues.`;
}

const oldestFirst = (factory) => [...(factory.store.listIssues?.() ?? [])].reverse();

// { kind, text } for a waiting issue, or null when it is not waiting.
export function waitReason(factory, issue) {
  const issues = oldestFirst(factory);
  const found = issues.some((other) => other.id === issue.id);
  const reason = waitsOf(factory, found ? issues : [...issues, issue]).waits[issue.id];
  return reason ? { kind: reason.kind, text: reason.text } : null;
}

// Every wait in the ledger from one scheduler run, as { id: { kind, text } }.
// A list or status request takes this once and looks each issue up, instead
// of running the scheduler per issue with waitReason.
export function allWaits(factory) {
  const waits = waitsOf(factory, oldestFirst(factory)).waits;
  return Object.fromEntries(Object.entries(waits).map(([id, wait]) => [id, { kind: wait.kind, text: wait.text }]));
}

// `waits` is an allWaits result to count instead of running the scheduler.
export function waitCounts(factory, issues, waits) {
  const counts = { blocked: 0, slot: 0, lane: 0, capacity: 0 };
  for (const reason of Object.values(waits ?? waitsOf(factory, issues ? [...issues].reverse() : oldestFirst(factory)).waits)) {
    if (reason.kind) counts[reason.kind] += 1;
  }
  return counts;
}

// Writes each issue's reason in place. A missing-def note is left alone.
export async function noteWaitReasons(factory, issues) {
  const { waits, cycle } = waitsOf(factory, issues);
  checkWaitGraph(factory, cycle);
  for (const issue of issues) {
    if (String(issue.waiting ?? "").startsWith("waiting for the workflows")) continue;
    const reason = waits[issue.id];
    if (!reason) {
      if (issue.waiting || issue.wait_kind) {
        await factory.store.update(issue, (draft) => {
          delete draft.waiting;
          delete draft.wait_kind;
        });
      }
      continue;
    }
    if (issue.waiting === reason.text && issue.wait_kind === reason.kind) continue;
    await factory.store.update(issue, (draft) => {
      draft.waiting = reason.text;
      draft.wait_kind = reason.kind;
    });
  }
}
