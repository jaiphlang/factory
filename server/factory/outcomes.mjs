// How an issue that came from outside ended, for whoever filed it there.
// An issue filed through the API with `external` (a tracker issue, for
// example) carries where it came from; when it ends (done, rejected or
// undone) the API lists it with its outcome until a client marks it
// reported (GET /api/issues?external=<type>&unreported=1, then POST
// /api/issues/<id>/reported). Writing the outcome back to the tracker is
// the client's job: the shipped GitHub import flow does it. The factory
// knows no tracker.

import { untrustedOrigin } from "./intake.mjs";

const REPORT_STATES = ["done", "rejected", "reverted"];

// A topic: the API routes (server/http/issues.mjs) call these as factory
// methods.

// Whether `issue` has ended in a way its external origin has not been told.
export function unreported(_factory, issue) {
  return Boolean(issue.external) && REPORT_STATES.includes(issue.state) && issue.external.reported !== issue.state;
}

const REPORT_LIMIT = 1500;

// The outcome in plain words. An issue with an untrusted origin gets only
// the fixed sentence: agent text can echo what that input steered it to
// read, and this goes to a tracker the public may read. The origin is
// untrustedOrigin, the same one inheritMarks uses: an untrusted author,
// or an untrusted mark folded or referenced onto this issue. A missing
// trusted flag counts as untrusted. The audited mark stays out of this
// check: it concerns landing gates, not what may be posted.
export function outcomeMessage(factory, issue) {
  const open = issue.external?.trusted === true && !untrustedOrigin(issue);
  const extra = (text) => (open && text ? `\n\n${text}` : "");
  let message;
  if (issue.state === "done" && !issue.commit && issue.delegated) {
    message = `Jaiph Factory delegated this issue to the child factory "${issue.delegated.child}", where it was done as ${issue.delegated.issue}, and a maintainer approved the result.`;
  } else if (issue.state === "done") {
    message = `Jaiph Factory landed a change for this issue as commit \`${String(issue.commit ?? "").slice(0, 12)}\` on \`${factory.baseBranch}\` (${issue.merge?.auto ? "merged automatically: safety at or above the minimum, the reviewing agent recommended it, and the guardrails passed" : "approved by a maintainer"}). It is in the factory's clone and reaches the repository when a maintainer ships it.${extra(issue.review?.summary)}`;
  } else if (issue.state === "reverted") {
    message = "The change Jaiph Factory landed for this issue was undone.";
  } else {
    const why = [...(issue.thread ?? [])].reverse().find((entry) => ["declined", "rejected", "dismissed"].includes(entry.kind))?.text;
    message = `Jaiph Factory is not working on this issue.${extra(why)}`;
  }
  return message.length > REPORT_LIMIT ? `${message.slice(0, REPORT_LIMIT - 1)}…` : message;
}

// Marks the outcome `state` of `issue` reported. The state must be the
// issue's current end state, so an outcome is never marked before it
// happened.
export async function markReported(factory, issue, state) {
  if (!issue.external) return { ok: false, error: `${issue.id} did not come from outside: it has no external origin` };
  if (!REPORT_STATES.includes(issue.state) || state !== issue.state) return { ok: false, error: `${issue.id} is ${issue.state}, not ${state}: only its current end state (${REPORT_STATES.join(", ")}) can be marked reported` };
  await factory.store.update(issue, (draft) => {
    draft.external.reported = state;
  });
  return { ok: true };
}
