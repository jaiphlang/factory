// What an issue is: the states it can be in, what a new one holds, how a
// history row reads back, and the one change older files get when read.
// The store (index.mjs) gives a new issue its id and writes it.

import { DEFAULT_PRIORITY, priorityFromSeverity } from "../core/priority.mjs";
import { isSuggestedSafety, safetyFromRisk } from "../core/safety.mjs";
import { openingFields } from "./issue-file.mjs";

export const STATES = [
  "queued", // waiting for triage: where every new issue starts
  "triaging",
  "needs_info", // triage asked the requester a question
  "plan_review", // a human approves, revises, or rejects the plan
  "ready", // approved plan, waiting for a build slot
  "building",
  "delegated", // a child factory works on it; the factory polls it for the outcome
  "built", // the builder's patch, waiting for the reviewing agent
  "reviewing", // an agent reviews the patch
  "reviewed", // stored by older factories (waiting for the check); migration 0006 moves it to built
  "merging", // Integrate is replaying, testing and landing it
  "review", // a human decides on the patch
  "approved", // approved, waiting for Integrate
  "landing", // landed; the host validates the workflows it changes (or a sync resolution lands)
  "done", // landed as a commit in the factory's clone
  "reverted", // landed, then undone
  "rejected",
  "split", // triage turned the request into other issues: new ones, or plans of existing ones
  "attention", // something went wrong; a human decides what happens next
];

// States in which a human, not the factory, has the next move.
export const HUMAN_STATES = ["needs_info", "plan_review", "review", "attention"];
export const ACTIVE_STATES = ["triaging", "building", "reviewing", "merging", "landing"];

// Field-change rows keep the same columns; the field name is recovered from
// a note like `priority medium → low`. A first-word match is not enough:
// auto-merge's Approved note is `safety N meets your minimum…`. Notes
// written before safety say risk.
const FIELD_NOTE = /^(priority|after|tier|effort|risk|safety) .* → /;

export function historyEntry(row) {
  const entry = { at: row.at, from: row.from, to: row.to, by: row.by, note: row.note };
  if (STATES.includes(row.to)) return entry;
  const field = FIELD_NOTE.exec(row.note ?? "")?.[1];
  if (field) entry.field = field;
  return entry;
}

// Issues stored before safety rated risk, on the reverse scale (safety =
// 11 - risk). Every backend's issues are converted as the store loads
// them, in memory: a stored issue says safety once it is next written.
export function remapRisk(issue) {
  if ("risk" in issue) {
    if (issue.risk !== "" && issue.risk !== null && (issue.safety === undefined || issue.safety === "")) issue.safety = safetyFromRisk(issue.risk);
    delete issue.risk;
  }
  if ("suggested_risk" in issue) {
    if (isSuggestedSafety(issue.suggested_risk) && !issue.suggested_safety) issue.suggested_safety = 11 - issue.suggested_risk;
    delete issue.suggested_risk;
  }
}

const CLOSED = new Set(["done", "reverted", "rejected", "split"]);

// Older files stored a severity. It is ignored; an open issue still at the
// default medium priority takes the mapped one once, recorded as a field
// change. The key is dropped. Returns whether the issue must be written.
export function remapSeverity(issue) {
  const mapped = priorityFromSeverity(issue.severity);
  delete issue.severity;
  if (!mapped || issue.priority !== DEFAULT_PRIORITY || mapped === issue.priority || CLOSED.has(issue.state)) return false;
  issue.history.push({
    at: new Date().toISOString(), by: "factory", field: "priority",
    from: issue.priority, to: mapped, note: `priority ${issue.priority} → ${mapped}`,
  });
  issue.priority = mapped;
  return true;
}

export function newIssue(id, now, { title, body = "", source = "human", state = "queued", fingerprint = "", by = "human", type = "change", plan = "", priority = "", safety = "", suggested_safety = "", tier = "", effort = "", external = null, kind = "", summary = "", parent = "", after = "", child = "", untrusted = "", audited = "", upstream = "", undoes = "", note = "" }) {
  return {
    id,
    // "change" changes the project; "flows" changes the factory's workflows.
    type,
    title: String(title).replace(/\s+/g, " ").trim().slice(0, 200) || "Untitled",
    body: String(body),
    source,
    fingerprint,
    state,
    kind,
    // priority: "very high", "high", "medium", "low" or "lowest", which waiting issue is taken first.
    // suggested_safety: the requester's optional 1-10 hint; triage rates safety itself.
    ...openingFields({ priority, safety, suggested_safety }),
    tier, // chosen by triage: "quick", "deep" or "" (deep); agents.jh maps it to agents
    effort, // chosen by triage: "low", "medium", "high" or ""
    summary,
    plan,
    question: "",
    form: null, // the fields triage asked the question with, or null for free text
    feedback: "",
    requests_from: null, // where in the thread the current change requests start (factory/requests.mjs)
    review_fixes: 0, // rounds the reviewing agent has sent this back to build
    fresh: false,
    attempts: 0,
    patch: null, // the current patch: stage, base, size, check, content id
    submitted: null, // type "patch": the file, base and author it was submitted with
    confidence: null, // the builder's score for the patch, null when the workflows do not score (core/scores.mjs)
    quality: null, // the reviewer's score for the patch, likewise
    review: null, // the agent's recommendation from the check
    key_changes: null, // cited excerpts for the patch panel; null when none were given (core/key-changes.mjs)
    merge: null, // why it was merged automatically or sent to a human
    external, // the tracker issue this was imported from
    parent, // the issue triage split this one out of
    children: [], // when split: the issues the request went to
    after, // an issue that must be done before this one is built
    child: String(child ?? ""), // the child factory this part is for; delegated once `after` has landed there
    hold: "", // why a split request's chain is held, or a part could not be delegated; empty otherwise
    delegated: null, // when delegated: the child factory, its issue id, and that issue's last known state
    untrusted, // set when untrusted input was folded into or referenced by this issue: it never merges without a human
    audited, // the audit-filed issue this one was split from, absorbed or references: it never merges without a human
    upstream, // stored on sync-conflict issues, which are no longer filed (migration 0007)
    undoes, // an "Undo I-x" issue: the landed issue whose commit its patch takes out (clone.mjs)
    approved_patch_id: "",
    approved_change_id: "", // the approved patch's change id (core/patch.mjs): a replay that matches it keeps the approval
    commit: "",
    landed_at: null,
    reverted_by: "",
    limit_retries: 0,
    interruptions: 0, // runs cut off by a restart since the last success
    interventions: 0, // the watchdog's fixes since the last success (watchdog.mjs)
    error: "",
    failed_from: "",
    after_closed: "", // in attention because `after` closed, not because a run failed
    runs: [],
    thread: [],
    history: [{ at: now, from: "", to: state, by, note: note || `created from ${source}` }],
    created_at: now,
    updated_at: now,
  };
}
