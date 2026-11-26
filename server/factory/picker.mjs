// Which waiting work gets the next free agent slot. Pure: it reads the work
// that waits, the work that runs and the rotation pointer, and returns the
// next start with the pointer after it. One rule, with one slot or many:
//
//   1. Only the highest priority that has runnable work in any stage.
//   2. Within it, the next stage in the rotation that has runnable work at
//      that priority, starting at the pointer.
//   3. Within that stage, the oldest item (`waiting` comes oldest first).
//
// The pointer moves past the stage that started, so the next slot looks at
// the stage after it first. It lives in memory: after a restart it is back
// at triage, which only changes whose turn is first.
//
// A sync-conflict issue is the one exception: while it is waiting and able
// to start, it takes the slot before this rule, whatever its priority or
// stage. The pointer stays put, so the exception does not spend another
// stage's turn. With no conflict waiting, the three steps are the whole rule.

import { PRIORITIES, normalizePriority } from "../core/priority.mjs";
import { stageKey } from "./stages.mjs";

// "schedule" is a due schedule that calls an agent.
export const ROTATION = ["triage", "build", "review", "rebase", "check", "schedule"];

// Whether `item` may start next to `running`. The check takes one at a
// time (`limits.lane`: the lane is busy with a sync, landing or check);
// builds stop at `limits.builds` (max_parallel_builds).
export function runnable(item, running, limits) {
  if (stageKey(item.stage) === "check") return !limits.lane && !running.some((run) => stageKey(run.stage) === "check");
  if (item.stage === "build") return running.filter((run) => run.stage === "build").length < (limits.builds ?? Infinity);
  // Rebases refresh patches off the lane (freshen.mjs); a few at once.
  if (item.stage === "rebase") return running.filter((run) => run.stage === "rebase").length < (limits.rebases ?? Infinity);
  return ROTATION.includes(item.stage);
}

// waiting: [{ stage, priority, ... }]; running: [{ stage }], one per run
// holding an agent slot; pointer: index in ROTATION of the stage to look at
// first; limits: { slots, builds, lane }. Returns { item, pointer } or null
// when no slot is free or nothing can run.
export function pickNext(waiting, running, pointer, limits) {
  if (running.length >= limits.slots) return null;
  const open = waiting.filter((item) => runnable(item, running, limits));
  if (open.length === 0) return null;
  const first = Number.isInteger(pointer) ? ((pointer % ROTATION.length) + ROTATION.length) % ROTATION.length : 0;
  const conflict = open.find((item) => item.issue?.type === "sync");
  if (conflict) return { item: conflict, pointer: first };
  const rank = (item) => PRIORITIES.indexOf(normalizePriority(item.priority));
  const top = Math.min(...open.map(rank));
  for (let step = 0; step < ROTATION.length; step += 1) {
    const at = (first + step) % ROTATION.length;
    const item = open.find((entry) => entry.stage === ROTATION[at] && rank(entry) === top);
    if (item) return { item, pointer: (at + 1) % ROTATION.length };
  }
  return null;
}
