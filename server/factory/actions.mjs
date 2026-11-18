// What a human can do to an issue, and in which states.

import { ActionError } from "../core/errors.mjs";

export function act(factory, id, action, { text = "", plan, fresh = false } = {}) {
  const issue = factory.store.getIssue(id);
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

  switch (action) {
    case "comment":
      requireNote("a comment");
      factory.store.say(issue, "human", "comment", note);
      break;
    case "accept":
      expect("proposed");
      // A workflow edit has no triage: the instruction is the plan.
      factory.store.transition(issue, issue.type === "flows" ? "ready" : "queued", "human", "proposal accepted");
      break;
    case "dismiss":
      expect("proposed");
      if (note) factory.store.say(issue, "human", "dismissed", note);
      factory.store.transition(issue, "rejected", "human", "proposal dismissed");
      break;
    case "answer":
      expect("needs_info");
      requireNote("an answer");
      factory.store.say(issue, "human", "answer", note);
      factory.store.transition(issue, "queued", "human", "question answered");
      break;
    case "approve_plan":
      expect("plan_review");
      if (typeof plan === "string" && plan.trim() && plan !== issue.plan) {
        issue.plan = plan;
        factory.store.say(issue, "human", "edited plan", "The plan was edited before approval.");
      }
      factory.store.transition(issue, "ready", "human", "plan approved");
      break;
    case "revise_plan":
      expect("plan_review");
      requireNote("feedback for the new plan");
      factory.store.say(issue, "human", "plan feedback", note);
      factory.store.transition(issue, "queued", "human", "plan sent back for revision");
      break;
    case "approve":
      expect("review");
      if (issue.patch?.check !== "passed" && issue.type !== "flows") {
        throw new ActionError("the check command does not pass on this patch; request changes or reject it");
      }
      // What you approve is this exact change. If it has to be replayed
      // on a newer base and comes out different, it returns to you.
      issue.approved_patch_id = issue.patch.id;
      factory.store.transition(issue, "approved", "human", "patch approved");
      break;
    case "request_changes":
      expect("review", "attention");
      requireNote("the requested changes");
      issue.feedback = note;
      issue.fresh = Boolean(fresh) || !issue.patch;
      issue.error = "";
      issue.approved_patch_id = "";
      issue.review_fixes = 0;
      factory.store.say(issue, "human", "requested changes", note);
      factory.store.transition(issue, "ready", "human", "changes requested");
      break;
    case "reject":
      expect("plan_review", "review", "needs_info", "attention", "queued", "ready", "built");
      if (note) factory.store.say(issue, "human", "rejected", note);
      factory.store.transition(issue, "rejected", "human", "rejected");
      break;
    case "retry":
      expect("attention");
      issue.error = "";
      issue.fresh = Boolean(fresh);
      issue.limit_retries = 0;
      issue.interruptions = 0;
      issue.review_fixes = 0;
      factory.store.transition(issue, issue.failed_from || "queued", "human", fresh ? "retry from a clean base" : "retry");
      break;
    case "reopen":
      expect("rejected");
      issue.review_fixes = 0;
      if (note) factory.store.say(issue, "human", "reopened", note);
      factory.store.transition(issue, issue.type === "flows" ? "ready" : "queued", "human", "reopened");
      break;
    default:
      throw new ActionError(`unknown action: ${action}`);
  }
  return issue;
}

export async function cancelIssue(factory, id) {
  const issue = factory.store.getIssue(id);
  if (!issue) throw new ActionError(`no such issue: ${id}`);
  const entry = factory.store.state.active.find((item) => item.issue === id);
  if (!entry) throw new ActionError(`${id} has no run in flight`);
  await factory.workers.byRole(entry.role).cancel(entry.run_id);
}
