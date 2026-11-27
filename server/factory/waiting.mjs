// One waiting reason per issue: what it waits for, and which kind that is
// (blocked, slot, lane, capacity). Reuses the I-0165 idle reasons and the
// I-0170 slot occupancy note. The text is rewritten in place; waiting adds
// no history line per tick.

import { stageKey } from "./stages.mjs";
import { conflictHold, conflictHoldText } from "./conflicts.mjs";
import { buildOverlap, overlapText } from "./overlap.mjs";
import { chainWait } from "./chain.mjs";
import { CLOSED_STATES } from "./intake.mjs";

const WAIT_STATES = ["queued", "ready", "built", "approved"];
const WORKFLOWS_WAIT = "waiting for the workflows";

// The issue this one still waits for (`after`), or null. Ready issues, and
// approved submitted patches, which skip the build. Closed targets are not
// a wait: the tick sends those to a human.
function blocker(factory, issue) {
  if (!issue.after) return null;
  if (issue.state !== "ready" && !(issue.state === "approved" && issue.type === "patch")) return null;
  const target = factory.store.getIssue?.(issue.after);
  if (!target || target.state === "done" || CLOSED_STATES.includes(target.state)) return null;
  return target;
}

export function slotText(factory) {
  const agents = (factory.store.state.active ?? []).filter((entry) => entry.role === "agent");
  const holders = [...new Set(agents.map((entry) => entry.issue).filter(Boolean))];
  const max = factory.config.maxConcurrent;
  return `waiting for an agent slot: ${agents.length} of ${max} in use${holders.length ? ` by ${holders.join(", ")}` : ""}`;
}

function capacityText(factory) {
  if (factory.paused) return "waiting for capacity: paused";
  if (factory.budget?.()?.exhausted) return "waiting for capacity: budget";
  const usage = factory.usage?.();
  if (usage?.state !== "holding") return "";
  const why = String(usage.last?.why ?? "").replace(/^Claude is at /, "Claude at ").replace(/ \(limit [^)]+\)$/, "");
  return `waiting for capacity: ${why || "held"}`;
}

function laneText(factory) {
  const holder = (factory.store.state.active ?? []).find((entry) => entry.lane);
  if (holder?.batch?.length > 1) return `waiting for the lane: a batch of ${holder.batch.length} is being integrated`;
  if (!holder?.issue) return "waiting for the lane";
  const doing = holder.stage === "land" || holder.def === "land" ? "landing"
    : stageKey(holder.stage) === "check" || holder.def === "integrate" ? "integrating"
    : "using the lane";
  return `waiting for the lane: ${holder.issue} is ${doing}`;
}

// Approved patches wait on the conflict issue for the whole time the lane
// is held.
function conflictWait(factory, issue) {
  if (issue.type === "sync") return null;
  const hold = conflictHold(factory);
  if (!hold) return null;
  if (issue.state !== "approved") return null;
  return { kind: "blocked", text: conflictHoldText(factory, hold) };
}

// { kind, text } for a waiting issue, or null when it is not waiting.
export function waitReason(factory, issue) {
  if (String(issue.waiting ?? "").startsWith(WORKFLOWS_WAIT)) return { kind: "", text: issue.waiting };
  const conflict = conflictWait(factory, issue);
  if (conflict) return conflict;
  // A part for a child waits on the part before it, not on a slot. The
  // sentence is the same blocked note as below.
  if (issue?.child && (issue.state === "ready" || issue.state === "plan_review")) return chainWait(factory, issue);
  if (!WAIT_STATES.includes(issue.state)) return null;
  const target = blocker(factory, issue);
  if (target) return { kind: "blocked", text: `waiting for ${target.id} (${target.state})` };
  const overlap = issue.state === "ready" ? buildOverlap(factory, issue) : null;
  if (overlap) return { kind: "blocked", text: overlapText(overlap) };
  const capacity = capacityText(factory);
  if (capacity) return { kind: "capacity", text: capacity };
  const stage = issue.state === "queued" ? "triage" : issue.state === "ready" ? "build" : "";
  const full = stage ? factory.tierFull?.(factory.workTier?.(stage, issue)) : "";
  if (full) return { kind: "capacity", text: `waiting for capacity: ${full}` };
  if (issue.state === "approved" && factory.laneBusy?.()) return { kind: "lane", text: laneText(factory) };
  const agents = (factory.store.state.active ?? []).filter((entry) => entry.role === "agent");
  const max = factory.config?.maxConcurrent;
  if (Number.isFinite(max) && agents.length >= max) return { kind: "slot", text: slotText(factory) };
  return null;
}

export function waitCounts(factory, issues) {
  const counts = { blocked: 0, slot: 0, lane: 0, capacity: 0 };
  for (const issue of issues ?? factory.store.listIssues()) {
    const reason = waitReason(factory, issue);
    if (reason?.kind) counts[reason.kind] += 1;
  }
  return counts;
}

// Writes each issue's reason in place. A missing-def note is left alone.
export function noteWaitReasons(factory, issues) {
  for (const issue of issues) {
    if (String(issue.waiting ?? "").startsWith(WORKFLOWS_WAIT)) continue;
    const reason = waitReason(factory, issue);
    if (!reason) {
      if (issue.waiting || issue.wait_kind) {
        delete issue.waiting;
        delete issue.wait_kind;
        factory.store.saveIssue(issue);
      }
      continue;
    }
    if (issue.waiting === reason.text && issue.wait_kind === reason.kind) continue;
    issue.waiting = reason.text;
    issue.wait_kind = reason.kind;
    factory.store.saveIssue(issue);
  }
}
