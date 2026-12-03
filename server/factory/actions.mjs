// What a human can do to an issue, and in which states.

import { isPerson } from "../core/actor.mjs";
import { ActionError } from "../core/errors.mjs";
import { isPriority, PRIORITIES } from "../core/priority.mjs";
import { cancelRun, markCancelled } from "./cancel.mjs";
import { recordFieldChange } from "./fields.mjs";
import { CLOSED_STATES } from "./intake.mjs";
import { startRequests } from "./requests.mjs";

// The worker says the run is gone: 404, 409, or those two phrases. Other
// worker errors still fail. Shared by comment, request_changes, and reject.
function alreadyFinished(error) {
  const status = error.status;
  const text = String(error.message ?? "");
  return status === 404 || status === 409 || /run already finished|run not found/i.test(text);
}

// Stops the run in flight on an issue, if any, and forgets it.
export async function cancelActiveRun(factory, issue, who) {
  // An Integrate run holds every issue of its batch; cancelling it puts the
  // others back in approved when it settles.
  const entry = factory.store.state.active.find((item) => item.issue === issue.id || item.batch?.includes(issue.id));
  if (!entry) return false;
  await cancelRun(factory, entry, who, alreadyFinished);
  // Settle may have already taken the entry; do not overwrite a finished run.
  if (!factory.store.state.active.some((item) => item.run_id === entry.run_id)) return false;
  const record = issue.runs.find((item) => item.run_id === entry.run_id);
  if (record) record.status = "cancelled";
  factory.store.removeActive(entry.run_id);
  await factory.workers?.releaseRun?.(entry.run_id);
  factory.store.saveIssue(issue);
  return true;
}

function racedReason(issue) {
  if (issue.state === "ready") return "Triage just finished; the plan is ready, and your note was added";
  return `The run just finished; ${issue.id} is ${issue.state}, and your note was added`;
}

const REJECTABLE = ["plan_review", "review", "needs_info", "attention", "queued", "ready", "built", "approved", "delegated"];

// A child factory finished this issue. Approve accepts that result and does
// not land anything here. A patch still on the issue was built here earlier
// (a note sends a built issue back to queued and keeps the patch); it is not
// the child's result, so a passing or failing check on it does not decide.
const delegatedResult = (issue) => issue.delegated?.state === "done";

// A submitted patch that failed a gate before triage never reaches an agent.
const refusedSubmission = (issue) => issue.type === "patch" && issue.state === "attention" && issue.failed_from === "queued";

export async function act(factory, id, action, { text = "", plan, fresh = false, priority = "", dependents, by = "human" } = {}) {
  let issue = factory.store.getIssue(id);
  if (!issue) throw new ActionError(`no such issue: ${id}`);
  const note = String(text).trim();
  const expect = (...states) => {
    if (!states.includes(issue.state)) {
      throw new ActionError(`"${action}" is not available while ${issue.id} is ${issue.state}`);
    }
  };
  const requireNote = (what) => {
    if (!note) throw new ActionError(`${what} is required`);
  };
  const refresh = () => {
    issue = factory.store.getIssue(id) ?? issue;
  };
  // `by` is the caller the HTTP layer worked out (core/actor.mjs). A name the
  // factory uses for itself is not a caller, so it is this factory's human; only
  // the parent proxy may say the actor is the parent's human (issues.mjs).
  const actor = by === "parent" || isPerson(by) ? String(by) : "human";

  try {
    switch (action) {
    case "comment": {
      requireNote("a comment");
      if (CLOSED_STATES.includes(issue.state)) throw new ActionError(`${issue.id} is ${issue.state}; a comment would not reopen it`);
      // A delegated issue stays with the child. The note is recorded; the
      // poll keeps following the child, and this factory does not build it.
      if (issue.state === "delegated") {
        factory.store.say(issue, actor, "comment", note);
        break;
      }
      // Any other open issue goes back to triage. Cancel an in-flight run
      // first so the tick does not start a second one, then record the note.
      await cancelActiveRun(factory, issue, { caller: "human", reason: `${actor} added a note to ${issue.id}` });
      refresh();
      const requeue = !CLOSED_STATES.includes(issue.state);
      // Sending it back ends a finished delegation, so a later question is ours.
      if (requeue) issue.delegated = null;
      factory.store.say(issue, actor, "comment", note);
      if (requeue && issue.state !== "queued") {
        factory.store.transition(issue, "queued", actor, "sent back to triage");
      }
      break;
    }
    case "priority":
      // Only the order among waiting issues changes; a running one keeps running.
      if (CLOSED_STATES.includes(issue.state)) throw new ActionError(`the priority of ${issue.id} cannot change while it is ${issue.state}`);
      if (!isPriority(priority)) throw new ActionError(`priority must be one of ${PRIORITIES.join(", ")}`);
      recordFieldChange(issue, "priority", priority, actor);
      factory.store.saveIssue(issue);
      break;
    case "answer":
      expect("needs_info");
      requireNote("an answer");
      // An answer takes back an issue a child factory did not finish: it is triaged here.
      issue.delegated = null;
      factory.store.say(issue, actor, "answer", note);
      if (issue.type === "flows") {
        // A workflow edit skips triage: the answer goes to its next attempt.
        issue.feedback = `You asked: ${issue.question}\nAnswer: ${note}`;
        issue.question = "";
        factory.store.transition(issue, "ready", actor, "question answered");
        break;
      }
      factory.store.transition(issue, "queued", actor, "question answered");
      break;
    case "approve_plan":
      expect("plan_review");
      if (typeof plan === "string" && plan.trim() && plan !== issue.plan) {
        issue.plan = plan;
        factory.store.say(issue, actor, "edited plan", "The plan was edited before approval.");
      }
      // Requests for changes made before this approval are behind it.
      startRequests(factory, issue);
      // A submitted patch is the work already: it skips the build.
      if (issue.type === "patch") factory.store.transition(issue, "built", actor, "plan approved; the submitted patch skips the build and goes to agent review");
      else factory.store.transition(issue, "ready", actor, "plan approved");
      break;
    case "revise_plan":
      expect("plan_review");
      requireNote("feedback for the new plan");
      factory.store.say(issue, actor, "plan feedback", note);
      factory.store.transition(issue, "queued", actor, "plan sent back for revision");
      break;
    case "approve":
      expect("review");
      if (delegatedResult(issue)) {
        // Nothing lands here: the change is in the child's repository.
        // Drop any earlier approval so the tick does not land the old patch.
        issue.approved_patch_id = "";
        issue.approved_change_id = "";
        factory.store.transition(issue, "done", actor, `result on ${issue.delegated.child} approved`);
        break;
      }
      if (issue.patch?.check === "failed" && issue.type !== "flows") {
        throw new ActionError("the tests that cover this patch fail; request changes or reject it");
      }
      // What you approve is this exact change; Integrate lands it. If
      // resolving a conflict changes it, it comes back to review.
      issue.approved_patch_id = issue.patch.id;
      issue.approved_change_id = issue.patch.change_id ?? "";
      factory.store.transition(issue, "approved", actor, "patch approved");
      break;
    case "request_changes":
      expect("review", "attention");
      if (delegatedResult(issue)) throw new ActionError(`${issue.id} was built on ${issue.delegated.child}; ask for changes there, or approve or reject it here`);
      if (refusedSubmission(issue)) throw new ActionError(`${issue.id} was refused before triage, so no agent may build it; submit a corrected patch, or reject it`);
      requireNote("the requested changes");
      await cancelActiveRun(factory, issue, { caller: "human", reason: `${actor} requested changes on ${issue.id}` });
      refresh();
      if (!["review", "attention"].includes(issue.state)) {
        factory.store.say(issue, actor, "requested changes", note);
        throw new ActionError(racedReason(issue));
      }
      // Kept in the thread; the builder and reviewers get every request
      // since the plan was approved (requests.mjs). An issue from before
      // that list existed starts it here.
      if (!Number.isInteger(issue.requests_from)) startRequests(factory, issue);
      issue.feedback = note;
      issue.fresh = Boolean(fresh) || !issue.patch;
      issue.error = "";
      issue.approved_patch_id = "";
      issue.approved_change_id = "";
      issue.review_fixes = 0;
      factory.store.say(issue, actor, "requested changes", note);
      factory.store.transition(issue, "ready", actor, "changes requested");
      break;
    case "send_to_build":
      // A submitted patch that failed in Integrate (its conflict or the
      // tests): an agent fixes it as a build, keeping the patch. A note is
      // optional. Before Integrate it failed from "reviewed", which the
      // ledger migration turned into "built".
      expect("attention");
      if (issue.type !== "patch" || !["approved", "built", "reviewed"].includes(issue.failed_from)) throw new ActionError(`"send_to_build" is for a submitted patch that failed in Integrate; ${issue.id} is not one`);
      if (issue.after_closed) throw new ActionError(`${issue.id} waits because ${issue.after_closed} closed, not because it failed; retry to integrate it anyway`);
      issue.feedback = note || `The submitted patch failed in Integrate. Fix it, keeping the submitted change:\n\n${issue.error}`;
      issue.fresh = false;
      issue.error = "";
      issue.approved_patch_id = "";
      issue.approved_change_id = "";
      issue.review_fixes = 0;
      factory.store.say(issue, actor, "sent to build", issue.feedback);
      factory.store.transition(issue, "ready", actor, "sent to build: an agent fixes the submitted patch");
      break;
    case "reject": {
      expect(...REJECTABLE);
      // Each issue that waits for this one goes back to triage unless the
      // map says reject. The map is checked before anything changes.
      const choices = factory.dependentChoices(issue, dependents ?? {});
      await cancelActiveRun(factory, issue, { caller: "human", reason: `${actor} rejected ${issue.id}` });
      refresh();
      if (!REJECTABLE.includes(issue.state)) {
        if (note) factory.store.say(issue, actor, "rejected", note);
        throw new ActionError(racedReason(issue));
      }
      if (note) factory.store.say(issue, actor, "rejected", note);
      factory.store.transition(issue, "rejected", actor, "rejected");
      await factory.settleDependents(issue, choices, { how: note ? `rejected: ${note}` : "rejected", reason: note, by: actor });
      break;
    }
    case "retry":
      expect("attention");
      issue.error = "";
      issue.fresh = Boolean(fresh);
      issue.limit_retries = 0;
      issue.interruptions = 0;
      issue.interventions = 0;
      issue.review_fixes = 0;
      factory.store.transition(issue, issue.failed_from || "queued", actor, fresh ? "retry from a clean base" : "retry");
      break;
    case "reopen":
      expect("rejected");
      issue.review_fixes = 0;
      // A rejection ends the delegation. Reopening triages the issue here.
      issue.delegated = null;
      if (note) factory.store.say(issue, actor, "reopened", note);
      factory.store.transition(issue, issue.type === "flows" ? "ready" : "queued", actor, "reopened");
      break;
    default:
      throw new ActionError(`unknown action: ${action}`);
    }
    return issue;
  } catch (error) {
    if (!(error instanceof ActionError)) factory.log?.(`${action} ${id}: ${error.stack ?? error.message}`);
    throw error;
  }
}

export async function cancelIssue(factory, id, by = "human") {
  const issue = factory.store.getIssue(id);
  if (!issue) throw new ActionError(`no such issue: ${id}`);
  const entry = factory.store.state.active.find((item) => item.issue === id || item.batch?.includes(id));
  if (!entry) throw new ActionError(`${id} has no run in flight`);
  // Marked first, so settling reads it as your cancel, not as a failure.
  markCancelled(factory, entry, { caller: by, reason: `${id} cancelled from the issue page` });
  await factory.workers.byRun(entry).cancel(entry.run_id);
}
