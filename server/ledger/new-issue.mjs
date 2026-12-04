// What a new issue holds: every field, with what it means. The store
// (index.mjs) gives it an id and writes it.

import { openingFields } from "./issue-file.mjs";

export function newIssue(id, now, { title, body = "", source = "human", state = "queued", fingerprint = "", by = "human", type = "change", plan = "", priority = "", risk = "", suggested_risk = "", tier = "", effort = "", external = null, kind = "", summary = "", parent = "", after = "", child = "", untrusted = "", audited = "", upstream = "", undoes = "", note = "" }) {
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
    // suggested_risk: the requester's optional 1-10 hint; triage rates risk itself.
    ...openingFields({ priority, risk, suggested_risk }),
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
