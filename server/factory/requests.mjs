// The change requests a human made since the plan was last approved or
// triaged again. Each one is a "requested changes" message in the thread;
// the issue keeps only where the current list starts (`requests_from`, an
// index into the thread), so approving a plan or a new triage starts a fresh
// list. The builder and the reviewers see the whole list, oldest first, so a
// rebuild after a second request keeps what the first asked for.

import { isPerson } from "../core/actor.mjs";
import { resumesPartial } from "./intake.mjs";

export const REQUESTS_HEADING = "Change requests so far (all still apply unless a later one says otherwise)";

// The list stays under this many characters: older requests are clipped to
// their first lines, then left out oldest first. The newest is always whole.
const LIMIT = 8000;
const OLDER_LINES = 3;
const LINE_CHARS = 300;

// Starts a fresh list: later requests are counted from here.
export function startRequests(_factory, issue) {
  issue.requests_from = (issue.thread ?? []).length;
}

function changeRequests(issue) {
  if (!Number.isInteger(issue.requests_from)) return [];
  return (issue.thread ?? []).slice(issue.requests_from).filter((entry) => isPerson(entry.by) && entry.kind === "requested changes");
}

const stamp = (at) => (at ? `${String(at).slice(0, 10)} ${String(at).slice(11, 16)} UTC` : "date unknown");
const indent = (lines) => lines.map((line) => `   ${line}`).join("\n");

function entry(request, number, clipped) {
  const lines = String(request.text).split("\n");
  const kept = clipped ? lines.slice(0, OLDER_LINES).map((line) => (line.length > LINE_CHARS ? `${line.slice(0, LINE_CHARS)}…` : line)) : lines;
  const more = lines.length - kept.length;
  const tail = clipped && more > 0 ? `\n   (clipped: ${more} more line${more === 1 ? "" : "s"} in the issue's thread)` : "";
  return `${number}. Requested ${stamp(request.at)}:\n${indent(kept)}${tail}`;
}

// The list as text, or "" when there is none.
export function requestsText(_factory, issue, limit = LIMIT) {
  const list = changeRequests(issue);
  if (list.length === 0) return "";
  const render = (clipOlder, from = 0) => {
    const shown = list.map((request, index) => ({ request, index })).slice(from);
    const parts = shown.map(({ request, index }) => entry(request, index + 1, clipOlder && index < list.length - 1));
    if (from > 0) parts.unshift(`(${from} earlier request${from === 1 ? "" : "s"} left out for length; the issue's thread has them)`);
    return `${REQUESTS_HEADING}:\n\n${parts.join("\n\n")}`;
  };
  let text = render(false);
  if (text.length <= limit) return text;
  for (let from = 0; from < list.length; from += 1) {
    text = render(true, from);
    if (text.length <= limit) return text;
  }
  return text;
}

// The builder's `feedback`: the list, then notes on the last attempt that
// are not a human's request (a reviewer's, say). An issue from before the
// list existed has only `feedback`, which is passed on as it is.
export function builderFeedback(factory, issue) {
  const list = requestsText(factory, issue);
  const latest = changeRequests(issue).at(-1);
  const notes = issue.feedback && issue.feedback !== latest?.text ? issue.feedback : "";
  const text = !list ? issue.feedback ?? "" : notes ? `${list}\n\nNotes on the last attempt:\n${notes}` : list;
  return resumesPartial(issue) ? [text, UNFINISHED].filter(Boolean).join("\n\n") : text;
}

// Said to the builder next to "Previous attempt in the task directory:",
// which tells whether the work could be replayed.
export const UNFINISHED = "The previous attempt was stopped at its time budget and is unfinished. When the previous attempt is \"applied\", its work is in the task directory: finish it, and do not start over. When it is \"dropped\" or \"none\", build the whole plan from the task directory as it is.";

// The plan a reviewer reads: the approved plan, then the list.
export function withRequests(factory, issue, plan) {
  const list = requestsText(factory, issue);
  return list ? `${plan}\n\n## ${list}` : plan;
}
