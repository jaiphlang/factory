// A tick error that keeps coming back becomes one issue, updated in place and
// closed when the error stops. Until then it is only the sentence in the
// banner (explainError, with the raw text behind Details).

import { explainError } from "../core/explain.mjs";
import { CLOSED_STATES, holdsPatch } from "./intake.mjs";

export const REPEAT_MS = 5 * 60 * 1000;
const PREFIX = "tick-error:";
// An issue nobody has started on is closed outright; one in progress, or
// one holding a patch while it waits for an answer, is left.
const UNSTARTED = ["queued", "needs_info", "plan_review"];

// The same failure, whatever the numbers in it (ports, pids, counts).
const keyOf = (info, raw) => (info.known ? info.sentence : String(raw).split("\n")[0].replace(/\d+/g, "#").slice(0, 120));

function openIssue(factory, fingerprint) {
  return factory.store.listIssues().find((issue) => issue.fingerprint === fingerprint && !CLOSED_STATES.includes(issue.state)) ?? null;
}

export async function recordTickError(factory, raw, now = Date.now()) {
  const info = explainError(raw);
  factory.lastError = info.sentence;
  factory.lastErrorDetails = info.details;
  const key = keyOf(info, raw);
  if (factory.errorRun?.key !== key) factory.errorRun = { key, since: now };
  if (now - factory.errorRun.since < REPEAT_MS) return;
  const fingerprint = PREFIX + key;
  const body = `${info.sentence}\n\nThis has failed every tick since ${new Date(factory.errorRun.since).toISOString()}.\n\n**Details**\n\n\`\`\`\n${info.details}\n\`\`\``;
  const known = openIssue(factory, fingerprint);
  if (known) {
    if (known.body !== body) {
      await factory.store.update(known, (draft) => {
        draft.body = body;
      });
    }
    return;
  }
  const issue = await factory.store.createIssue({
    title: `Ticks keep failing: ${info.sentence}`.slice(0, 120), body, source: "factory", by: "factory", fingerprint, priority: "high",
  });
  factory.log(`the same tick error for ${Math.round(REPEAT_MS / 60000)}+ minutes; opened ${issue.id}`);
}

export async function clearTickError(factory) {
  factory.lastError = "";
  factory.lastErrorDetails = "";
  const key = factory.errorRun?.key;
  factory.errorRun = null;
  if (!key) return;
  const issue = openIssue(factory, PREFIX + key);
  if (!issue) return;
  if (UNSTARTED.includes(issue.state) && !holdsPatch(issue)) await factory.store.transition(issue, "rejected", "factory", "the error stopped");
  else await factory.store.say(issue, "factory", "comment", "The error stopped. Close this when the cause is fixed.");
}
