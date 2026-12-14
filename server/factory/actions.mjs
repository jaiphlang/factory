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
  await factory.store.update(issue, (draft) => {
    const record = draft.runs.find((item) => item.run_id === entry.run_id);
    if (record) record.status = "cancelled";
  });
  await factory.store.removeActive(entry.run_id);
  await factory.workers?.releaseRun?.(entry.run_id);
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
  // The state the action checked. Each write expects it still (store.update),
  // so a run that settles in between makes the action fail, not overwrite it.
  let checked = issue.state;
  const expect = (...states) => {
    if (!states.includes(issue.state)) {
      throw new ActionError(`"${action}" is not available while ${issue.id} is ${issue.state}`);
    }
    checked = issue.state;
  };
  const write = (recipe) => factory.store.update(issue, recipe, { expect: { state: checked } });
  const requireNote = (what) => {
    if (!note) throw new ActionError(`${what} is required`);
  };
  const refresh = () => {
    issue = factory.store.getIssue(id) ?? issue;
    checked = issue.state;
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
        await write((draft, op) => op.say(actor, "comment", note));
        break;
      }
      // Any other open issue goes back to triage. Cancel an in-flight run
      // first so the tick does not start a second one, then record the note.
      await cancelActiveRun(factory, issue, { caller: "human", reason: `${actor} added a note to ${issue.id}` });
      refresh();
      const requeue = !CLOSED_STATES.includes(issue.state);
      await write((draft, op) => {
        // Sending it back ends a finished delegation, so a later question is ours.
        if (requeue) draft.delegated = null;
        op.say(actor, "comment", note);
        if (requeue && draft.state !== "queued") op.transition("queued", actor, "sent back to triage");
      });
      break;
    }
    case "priority":
      // Only the order among waiting issues changes; a running one keeps running.
      if (CLOSED_STATES.includes(issue.state)) throw new ActionError(`the priority of ${issue.id} cannot change while it is ${issue.state}`);
      if (!isPriority(priority)) throw new ActionError(`priority must be one of ${PRIORITIES.join(", ")}`);
      await write((draft) => recordFieldChange(draft, "priority", priority, actor));
      break;
    case "answer":
      expect("needs_info");
      requireNote("an answer");
      await write((draft, op) => {
        // An answer takes back an issue a child factory did not finish: it is triaged here.
        draft.delegated = null;
        op.say(actor, "answer", note);
        if (draft.type !== "flows") return op.transition("queued", actor, "question answered");
        // A workflow edit skips triage: the answer goes to its next attempt.
        draft.feedback = `You asked: ${draft.question}\nAnswer: ${note}`;
        draft.question = "";
        op.transition("ready", actor, "question answered");
      });
      break;
    case "approve_plan":
      expect("plan_review");
      await write((draft, op) => {
        if (typeof plan === "string" && plan.trim() && plan !== draft.plan) {
          draft.plan = plan;
          op.say(actor, "edited plan", "The plan was edited before approval.");
        }
        // A note stays in the thread and is the builder's feedback (the build
        // prompt does not read the thread). It is not a change request: that
        // list starts fresh below and only holds later Request changes notes.
        if (note) {
          op.say(actor, "approved plan", note);
          draft.feedback = note;
        }
        // Requests for changes made before this approval are behind it.
        startRequests(factory, draft);
        // A submitted patch is the work already: it skips the build.
        // The plan is final here, including an edit just above, so an id
        // that appears only in it still marks the patch.
        if (draft.type === "patch") {
          factory.inheritReferenceMarks(draft);
          op.transition("built", actor, "plan approved; the submitted patch skips the build and goes to agent review");
        } else op.transition("ready", actor, "plan approved");
      });
      break;
    case "revise_plan":
      expect("plan_review");
      requireNote("feedback for the new plan");
      await write((draft, op) => {
        op.say(actor, "plan feedback", note);
        op.transition("queued", actor, "plan sent back for revision");
      });
      break;
    case "approve":
      expect("review");
      if (delegatedResult(issue)) {
        // Nothing lands here: the change is in the child's repository.
        // Drop any earlier approval so the tick does not land the old patch.
        await write((draft, op) => {
          if (note) op.say(actor, "approved", note);
          draft.approved_patch_id = "";
          draft.approved_change_id = "";
          op.transition("done", actor, `result on ${draft.delegated.child} approved`);
        });
        break;
      }
      if (issue.patch?.check === "failed" && issue.type !== "flows") {
        throw new ActionError("the tests that cover this patch fail; request changes or reject it");
      }
      // What you approve is this exact change; Integrate lands it. If
      // resolving a conflict changes it, it comes back to review. A note is
      // only in the thread: the build is already finished.
      await write((draft, op) => {
        if (note) op.say(actor, "approved", note);
        draft.approved_patch_id = draft.patch.id;
        draft.approved_change_id = draft.patch.change_id ?? "";
        op.transition("approved", actor, "patch approved");
      });
      break;
    case "request_changes":
      expect("review", "attention");
      if (delegatedResult(issue)) throw new ActionError(`${issue.id} was built on ${issue.delegated.child}; ask for changes there, or approve or reject it here`);
      if (refusedSubmission(issue)) throw new ActionError(`${issue.id} was refused before triage, so no agent may build it; submit a corrected patch, or reject it`);
      requireNote("the requested changes");
      await cancelActiveRun(factory, issue, { caller: "human", reason: `${actor} requested changes on ${issue.id}` });
      refresh();
      if (!["review", "attention"].includes(issue.state)) {
        await write((draft, op) => op.say(actor, "requested changes", note));
        throw new ActionError(racedReason(issue));
      }
      await write((draft, op) => {
        // Kept in the thread; the builder and reviewers get every request
        // since the plan was approved (requests.mjs). An issue from before
        // that list existed starts it here.
        if (!Number.isInteger(draft.requests_from)) startRequests(factory, draft);
        draft.feedback = note;
        draft.fresh = Boolean(fresh) || !draft.patch;
        draft.error = "";
        draft.approved_patch_id = "";
        draft.approved_change_id = "";
        draft.review_fixes = 0;
        op.say(actor, "requested changes", note);
        op.transition("ready", actor, "changes requested");
      });
      break;
    case "send_to_build":
      // A submitted patch that failed in Integrate (its conflict or the
      // tests): an agent fixes it as a build, keeping the patch. A note is
      // optional. Before Integrate it failed from "reviewed", which the
      // ledger migration turned into "built".
      expect("attention");
      if (issue.type !== "patch" || !["approved", "built", "reviewed"].includes(issue.failed_from)) throw new ActionError(`"send_to_build" is for a submitted patch that failed in Integrate; ${issue.id} is not one`);
      if (issue.after_closed) throw new ActionError(`${issue.id} waits because ${issue.after_closed} closed, not because it failed; retry to integrate it anyway`);
      await write((draft, op) => {
        draft.feedback = note || `The submitted patch failed in Integrate. Fix it, keeping the submitted change:\n\n${draft.error}`;
        draft.fresh = false;
        draft.error = "";
        draft.approved_patch_id = "";
        draft.approved_change_id = "";
        draft.review_fixes = 0;
        op.say(actor, "sent to build", draft.feedback);
        op.transition("ready", actor, "sent to build: an agent fixes the submitted patch");
      });
      break;
    case "reject": {
      expect(...REJECTABLE);
      // Each issue that waits for this one goes back to triage unless the
      // map says reject. The map is checked before anything changes.
      const choices = factory.dependentChoices(issue, dependents ?? {});
      await cancelActiveRun(factory, issue, { caller: "human", reason: `${actor} rejected ${issue.id}` });
      refresh();
      if (!REJECTABLE.includes(issue.state)) {
        if (note) await write((draft, op) => op.say(actor, "rejected", note));
        throw new ActionError(racedReason(issue));
      }
      await write((draft, op) => {
        if (note) op.say(actor, "rejected", note);
        op.transition("rejected", actor, "rejected");
      });
      await factory.settleDependents(issue, choices, { how: note ? `rejected: ${note}` : "rejected", reason: note, by: actor });
      break;
    }
    case "retry":
      expect("attention");
      await write((draft, op) => {
        draft.error = "";
        draft.fresh = Boolean(fresh);
        draft.limit_retries = 0;
        draft.interruptions = 0;
        draft.interventions = 0;
        draft.review_fixes = 0;
        op.transition(draft.failed_from || "queued", actor, fresh ? "retry from a clean base" : "retry");
      });
      break;
    case "reopen":
      expect("rejected");
      await write((draft, op) => {
        draft.review_fixes = 0;
        // A rejection ends the delegation. Reopening triages the issue here.
        draft.delegated = null;
        if (note) op.say(actor, "reopened", note);
        op.reopen(draft.type === "flows" ? "ready" : "queued", actor, "reopened");
      });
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
  await markCancelled(factory, entry, { caller: by, reason: `${id} cancelled from the issue page` });
  await factory.workers.byRun(entry).cancel(entry.run_id);
}
