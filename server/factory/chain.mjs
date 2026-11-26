// Order across child factories. Triage assigns each part a child and links
// them with `after`. A part is delegated only once the part it waits for
// has landed in that child's clone. A failure leaves the rest held, with
// the same sentence an issue shows when it waits on another (waiting.mjs,
// the I-0165 "why nothing runs" notes).

import { allChildren } from "./remote.mjs";

const CHAIN = new Set(["ready", "plan_review"]);
const FAILED = new Set(["rejected", "attention", "reverted", "split"]);

// A child id this factory actually has, or "".
export function knownChild(factory, id) {
  const name = String(id ?? "").trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(name) || !Array.isArray(factory.config?.children)) return "";
  return allChildren(factory).some((child) => child.id === name) ? name : "";
}

// States in which this factory has refused the result. A child that already
// reported done leaves delegated.state as "done"; Reject must not count.
const REFUSED = new Set(["rejected", "needs_info", "attention", "reverted", "split"]);

// Landed in the child's clone. Review still counts: the chain does not wait
// for this factory to accept the result. A later Reject does not. The same
// check is inlined in waitingFor (intake.mjs), which cannot import this file.
function landed(issue) {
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

function reasonFor(target, id) {
  return `waiting for ${target?.id ?? id} (${predecessorState(target)})`;
}

// A predecessor that will not land without a person: failed, rejected, or
// asking a question. Work still running is not this.
function stuck(target) {
  if (landed(target)) return false;
  if (!target) return true;
  return target.state === "needs_info" || FAILED.has(target.state) || FAILED.has(target.delegated?.state);
}

// The waiting note for a part assigned to a child, or null when it is not
// one, or when the part it waits for has already landed.
export function chainWait(factory, issue) {
  if (!issue?.child || !CHAIN.has(issue.state)) return null;
  if (issue.after) {
    const target = factory.store.getIssue?.(issue.after);
    if (!landed(target)) return { kind: "blocked", text: reasonFor(target, issue.after) };
  }
  if (issue.hold) return { kind: "blocked", text: issue.hold };
  return null;
}

function remember(factory, issue, text) {
  if ((issue.hold ?? "") === text) return;
  if (!text && issue.hold == null) return;
  issue.hold = text;
  factory.store.saveIssue(issue);
}

// The split request names the part that failed or was rejected, with the
// same sentence the waiting part shows. A chain that is merely running
// names nothing here: each part already shows what it waits for.
function noteParents(factory, issues) {
  for (const parent of issues) {
    if (parent.state !== "split") continue;
    let text = "";
    for (const id of parent.children ?? []) {
      const part = factory.store.getIssue(id);
      if (!part?.child || !part.after) continue;
      const target = factory.store.getIssue(part.after);
      if (!stuck(target)) continue;
      text = reasonFor(target, part.after);
      break;
    }
    remember(factory, parent, text);
  }
}

// A part filed because its predecessor looked landed. Reject after the
// child reported done sends it back to ready. The child's issue id is kept
// so a later release follows that issue instead of filing another.
function holdBack(factory, issue, why) {
  const record = issue.delegated;
  issue.delegated = record?.issue
    ? { child: record.child, issue: record.issue, state: "held", error: "" }
    : null;
  factory.store.transition(issue, "ready", "factory", why);
}

// Delegates every ready part whose predecessor has landed. One that is
// still waiting, or whose predecessor failed or was rejected, stays ready.
export async function advanceChains(factory, issues = factory.store.listIssues()) {
  for (const issue of issues) {
    if (issue.state !== "delegated" || !issue.child || !issue.after) continue;
    const target = factory.store.getIssue(issue.after);
    if (landed(target) || !stuck(target)) continue;
    holdBack(factory, issue, reasonFor(target, issue.after));
  }
  for (const issue of issues) {
    if (issue.state !== "ready" || !issue.child) continue;
    const target = issue.after ? factory.store.getIssue(issue.after) : null;
    if (issue.after && !landed(target)) {
      remember(factory, issue, "");
      continue;
    }
    try {
      await factory.delegate(issue.id, issue.child);
      remember(factory, issue, "");
    } catch (error) {
      if (issue.hold !== error.message) factory.log(`chain ${issue.id}: ${error.message}`);
      remember(factory, issue, error.message);
    }
  }
  noteParents(factory, issues);
}
