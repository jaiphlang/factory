// The `after` rules: which issue another waits for, and the order of parts
// across child factories. Pure: they read issues, change nothing.

import { CLOSED_STATES } from "../intake.mjs";

const CHAIN = new Set(["ready", "plan_review"]);
const FAILED = new Set(["rejected", "attention", "reverted", "split"]);
// States in which this factory has refused the result. A child that already
// reported done leaves delegated.state as "done"; Reject must not count.
const REFUSED = new Set(["rejected", "needs_info", "attention", "reverted", "split"]);

// Landed in the child's clone. Review still counts: the chain does not wait
// for this factory to accept the result. A later Reject does not.
export function landed(issue) {
  if (!issue || REFUSED.has(issue.state)) return false;
  return issue.delegated?.state === "done" || issue.state === "done";
}

// The state the waiting note names. A child rejection leaves this issue in
// needs_info; the note names the child's rejected (or failed) state.
function predecessorState(target) {
  if (!target) return "missing";
  if (FAILED.has(target.state)) return target.state;
  if (FAILED.has(target.delegated?.state)) return target.delegated.state;
  return target.state;
}

export function chainReason(target, id) {
  return `waiting for ${target?.id ?? id} (${predecessorState(target)})`;
}

// A predecessor that will not land without a person: failed, rejected, or
// asking a question. Work still running is not this.
export function chainStuck(target) {
  if (landed(target)) return false;
  if (!target) return true;
  return target.state === "needs_info" || FAILED.has(target.state) || FAILED.has(target.delegated?.state);
}

// What a part assigned to a child waits for: { text, on }, or null when it
// is not one, or when the part it waits for has already landed.
export function chainBlock(issue, getIssue) {
  if (!issue?.child || !CHAIN.has(issue.state)) return null;
  if (issue.after) {
    const target = getIssue(issue.after);
    if (!landed(target)) return { text: chainReason(target, issue.after), on: issue.after };
  }
  if (issue.hold) return { text: issue.hold, on: "" };
  return null;
}

// The issue a ready issue (or an approved submitted patch, which skips the
// build) waits for through `after`:
//   { target }         it is open: wait
//   { gone, target }   it closed without landing or does not exist: a person decides
//   null               nothing to wait for
export function afterWait(issue, getIssue) {
  // A part for a child is delegated by advanceChains, never built here.
  if (issue.child && CHAIN.has(issue.state)) {
    const target = issue.after ? getIssue(issue.after) : null;
    if (issue.after && !landed(target)) return { target: target ?? issue };
    return issue.state === "ready" ? { target: issue } : null;
  }
  if (!issue.after) return null;
  const target = getIssue(issue.after);
  if (target?.state === "done") return null;
  if (!target || CLOSED_STATES.includes(target.state)) return { gone: target ? `is ${target.state}` : "does not exist", target };
  return { target };
}

// The `after` hold on a start: only ready issues, and approved submitted
// patches. A closed target is not a wait (the tick sends it to a person).
export function afterBlocker(issue, getIssue) {
  if (issue.state !== "ready" && !(issue.state === "approved" && issue.type === "patch")) return null;
  const wait = afterWait(issue, getIssue);
  return wait && !wait.gone && wait.target !== issue ? wait.target : null;
}
