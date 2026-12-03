// The scheduler: the one place that decides what starts next and why every
// other issue waits. Pure: no I/O, no clock reads, no mutation. The tick
// gathers the state (schedule/state.mjs), calls schedule() and starts what it
// returns; the Floor and the idle reason read the same result.
//
//   schedule(state, policy, now) -> { starts, waits, pointer, cycle }
//
// state:  issues (as stored, oldest first), active runs, workers up or down,
//         paused, updating, flowsChanged, setup, syncHeld, capacity, budget,
//         full (tier text by issue id), refused (submitted patches triage
//         turns away), integrate (the batch Integrate would take), schedules
//         (due, call an agent), skip (starts that failed this tick).
// policy: slots, builds, rotation.
// starts: [{ stage, issue, batch?, schedule?, priority? }] in start order.
// waits:  { <issue id>: { kind, reason, on } }, one reason per waiting issue:
//         kind is blocked, slot, lane or capacity (or "" for a note), `on`
//         the issue it waits for. A hold also names its `rule`: after,
//         overlap, chain or sync.
//
// The holds, in the order an issue meets them: the workflows note, the sync
// hold, a part's chain order, `after`, the overlap hold, capacity (paused,
// update, budget, usage, tier), the lane, the slots. Every hold between
// issues is an edge of the wait graph (schedule/graph.mjs), which refuses an
// edge that would close a cycle, so no sequence of holds can deadlock.

import { PRIORITIES, normalizePriority } from "../core/priority.mjs";
import { stageKey } from "../core/status.mjs";
import { afterBlocker, afterWait, chainBlock, chainReason, chainStuck, landed } from "./schedule/after.mjs";
import { WaitGraph, afterRefusal } from "./schedule/graph.mjs";
import { findOverlap, overlapText } from "./schedule/overlap.mjs";
import { pickNext } from "./schedule/picker.mjs";

// The rules other modules need to name, through this one door.
export { WaitGraph, afterRefusal, afterWait, chainReason, chainStuck, landed };

const WAIT_STATES = ["queued", "ready", "built", "approved"];
const STAGE_OF = { queued: "triage", ready: "build", built: "review" };
const WORKFLOWS_WAIT = "waiting for the workflows";

const isAgent = (entry) => entry.role === "agent";
const rank = (priority) => PRIORITIES.indexOf(normalizePriority(priority));

function slotText(agents, max) {
  const holders = [...new Set(agents.map((entry) => entry.issue).filter(Boolean))];
  return `waiting for an agent slot: ${agents.length} of ${max} in use${holders.length ? ` by ${holders.join(", ")}` : ""}`;
}

function sinceText(holder) {
  const at = new Date(holder?.started_at ?? "");
  if (Number.isNaN(at.getTime())) return "";
  const two = (n) => String(n).padStart(2, "0");
  return `, since ${two(at.getHours())}:${two(at.getMinutes())}`;
}

function laneText(holder) {
  const since = sinceText(holder);
  if (holder?.batch?.length > 1) return `waiting for the lane: a batch of ${holder.batch.length} is being integrated`;
  if (holder?.def === "undo" && holder.issue) return `waiting for the lane: undoing ${holder.issue}${since}`;
  if (!holder?.issue) {
    if (holder?.def === "sync") return `waiting for the lane: the factory is taking your new commits (sync)${since}`;
    if (holder?.def === "save_files") return `waiting for the lane: saving files from the UI${since}`;
    return "waiting for the lane";
  }
  const doing = holder.stage === "land" || holder.def === "land" ? "landing"
    : stageKey(holder.stage) === "check" || holder.def === "integrate" ? "integrating"
    : "using the lane";
  return `waiting for the lane: ${holder.issue} is ${doing}`;
}

function capacityText(state, left) {
  if (state.paused) return "waiting for capacity: paused";
  if (state.updating) return "waiting for capacity: an update is in progress";
  if (left <= 0) return "waiting for capacity: budget";
  const { holding, why } = state.capacity ?? {};
  if (!holding) return "";
  const short = String(why ?? "").replace(/^Claude is at /, "Claude at ").replace(/ \(limit [^)]+\)$/, "");
  return `waiting for capacity: ${short || "held"}`;
}

// What could take an agent slot now, oldest first, with the holds that keep
// an issue out already applied. `held` (id -> wait) is filled with those
// holds; `graph` gets the overlap edges.
function candidates(state, graph, held, getIssue) {
  const work = [];
  const tierFull = (key) => Boolean(state.full?.[key]);
  for (const issue of state.issues) {
    const stage = STAGE_OF[issue.state];
    const hold = holdOf(state, issue, graph, getIssue);
    if (hold !== undefined) held.set(issue.id, hold);
    if (!stage || hold || hold === null || tierFull(issue.id)) continue;
    if (stage === "triage" && issue.type === "patch" && state.refused?.includes(issue.id)) continue;
    // A part for a child is delegated by advanceChains, never built here.
    if (stage === "build" && (!state.setup || issue.child)) continue;
    work.push({ stage, priority: issue.priority, issue: issue.id });
  }
  const batch = state.integrate ?? [];
  if (batch.length) work.push({ stage: "check", priority: getIssue(batch[0])?.priority, issue: batch[0], batch: [...batch] });
  for (const entry of state.schedules ?? []) if (!tierFull(`schedule:${entry.id}`)) work.push({ stage: "schedule", schedule: entry.id });
  return work;
}

// The hold that is about another issue or the sync; null when the issue is
// settled with no wait at all (a part for a child); undefined when the
// capacity, lane and slots decide. `after` first, then the overlap: an
// overlap that would make a patch wait for an issue that already waits for
// it is not a hold.
function holdOf(state, issue, graph, getIssue) {
  if (issue.state === "approved" && state.syncHeld) return { kind: "blocked", reason: state.syncHeld, on: "", rule: "sync" };
  const chain = chainBlock(issue, getIssue);
  if (issue.child && (issue.state === "ready" || issue.state === "plan_review")) return chain ? { kind: "blocked", reason: chain.text, on: chain.on, rule: "chain" } : null;
  if (!WAIT_STATES.includes(issue.state)) return null;
  const target = afterBlocker(issue, getIssue);
  if (target) return { kind: "blocked", reason: `waiting for ${target.id} (${target.state})`, on: target.id, rule: "after" };
  const overlap = issue.state === "ready" ? findOverlap(issue, state.issues, graph) : null;
  if (overlap) return { kind: "blocked", reason: overlapText(overlap), on: overlap.issue.id, rule: "overlap" };
  return undefined;
}

// Picks starts one at a time, the way a slot frees: priority, then stage in
// turn, then age. Never past the free slots, the build limit, the lane or
// what is left of the daily budget.
function pick(state, policy, work, left) {
  const running = state.active.filter(isAgent).map((entry) => ({ stage: entry.stage ?? "", issue: entry.issue }));
  const limits = { slots: policy.slots ?? Infinity, builds: policy.builds, lane: state.active.some((entry) => entry.lane) };
  const skip = new Set(state.skip ?? []);
  const key = (item) => (item.batch ? `check:${item.batch.join(",")}` : `${item.stage}:${item.issue ?? item.schedule}`);
  const starts = [];
  let pointer = policy.rotation ?? 0;
  while (starts.length < left) {
    const next = pickNext(work.filter((item) => !skip.has(key(item)) && !starts.some((done) => done.stage === item.stage && done.issue === item.issue && done.schedule === item.schedule)), running, pointer, limits);
    if (!next) break;
    starts.push({ ...next.item, pointer: next.pointer });
    pointer = next.pointer;
    running.push({ stage: next.item.stage, issue: next.item.issue });
    if (stageKey(next.item.stage) === "check") limits.lane = true;
  }
  return { starts, pointer };
}

export function schedule(state, policy = {}, now = 0) {
  const issues = state.issues ?? [];
  state = { ...state, issues, active: state.active ?? [] };
  const byId = new Map(issues.map((issue) => [issue.id, issue]));
  const getIssue = (id) => byId.get(id);
  const graph = new WaitGraph(issues);
  const held = new Map();
  const work = candidates(state, graph, held, getIssue);

  const left = Number.isFinite(state.budget?.left) ? Math.max(0, state.budget.left) : Infinity;
  const open = !state.paused && !state.updating && state.workers?.agent !== false && !state.flowsChanged && state.capacity?.allowed !== false;
  const { starts, pointer } = open ? pick(state, policy, work, left) : { starts: [], pointer: policy.rotation ?? 0 };

  // The runs as they will be once the starts are made: what waiting shows.
  const projected = [
    ...state.active,
    ...starts.map((item) => ({ role: "agent", stage: item.stage, issue: item.issue, batch: item.batch, lane: stageKey(item.stage) === "check" })),
  ];
  const agents = projected.filter(isAgent);
  const holder = projected.find((entry) => entry.lane);
  const starting = new Set(starts.flatMap((item) => item.batch ?? (item.issue ? [item.issue] : [])));
  const capacity = capacityText(state, left - starts.length);

  const waits = {};
  for (const issue of issues) {
    if (String(issue.waiting ?? "").startsWith(WORKFLOWS_WAIT)) {
      waits[issue.id] = { kind: "", reason: issue.waiting, on: "" };
      continue;
    }
    if (starting.has(issue.id)) continue;
    const wait = held.has(issue.id) ? held.get(issue.id) : ownWait(state, issue, { capacity, agents, holder, graph, max: policy.slots });
    if (wait) waits[issue.id] = wait;
  }
  return { starts, waits, pointer, cycle: graph.cycle() };
}

// The waits that are not about another issue: capacity, the lane, the slots.
function ownWait(state, issue, { capacity, agents, holder, graph, max }) {
  if (!WAIT_STATES.includes(issue.state)) return null;
  if (capacity) return { kind: "capacity", reason: capacity, on: "" };
  if (state.full?.[issue.id]) return { kind: "capacity", reason: `waiting for capacity: ${state.full[issue.id]}`, on: "" };
  if (issue.state === "approved" && holder) {
    const on = holder.issue && graph.addHold(issue.id, holder.issue) ? holder.issue : "";
    return { kind: "lane", reason: laneText(holder), on };
  }
  if (Number.isFinite(max) && agents.length >= max) return { kind: "slot", reason: slotText(agents, max), on: "" };
  return null;
}

// Every candidate start, in the order the slots would take them, with no slot,
// budget, pause or worker limit applied: what is ready to run if all of that
// were open.
export function waiting(state) {
  const issues = state.issues ?? [];
  const byId = new Map(issues.map((issue) => [issue.id, issue]));
  const work = candidates({ ...state, issues, active: [], skip: [] }, new WaitGraph(issues), new Map(), (id) => byId.get(id));
  return pick({ ...state, active: [], skip: [] }, { slots: Infinity, builds: Infinity, rotation: 0 }, work, Infinity).starts;
}
