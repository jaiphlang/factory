// The issue's history: state changes, the conversation, and every run.
// A run opens to show its steps, loaded the first time.

import { api } from "../lib/api.js";
import { h } from "../lib/dom.js";
import { byName, clock, live, phaseChip, phaseOf, priorityChip, prose, runChip, safetyChip, runTag, span, STATE, took } from "../lib/format.js";
import { foldSettle, stripRatingNote } from "../lib/settle-fold.js";
import { hooks, ui } from "../lib/state.js";

// issue.js is at the import cap; the reject dialog is reached through this file.
export { rejectIssue } from "./dependents.js";

// Steps of the runs a human opened, by run key.
export const stepsOf = new Map();
// Runs whose steps could not be loaded, by run key, with the reason.
export const stepErrors = new Map();

// A run's label as its one-word tag, explained on hover.
function runLabel(label, def) {
  const tag = runTag(label, def);
  return tag ? h("span", { class: "muted", title: tag.title || undefined }, tag.text) : null;
}

// A run in the timeline. It opens to show its steps, loaded on first use.
function runCard(run) {
  const summary = run.summary;
  const href = run.key ? `#/run/${encodeURIComponent(run.key)}` : null;
  const steps = run.key ? stepsOf.get(run.key) : null;
  const elapsed = !summary ? "" : summary.ended_at ? span(summary.started_at, summary.ended_at) : live(summary.started_at ?? run.started_at);
  const facts = summary
    ? [elapsed, summary.steps === null ? "" : `${summary.steps} step(s)`, summary.prompts ? `${summary.prompts} prompt(s)` : "", summary.failed_steps ? `${summary.failed_steps} failed` : "", summary.archived ? "archived" : ""].filter(Boolean).flatMap((part, i) => (i ? [" · ", part] : [part]))
    : "not on disk yet";
  return h("details", { class: "run-card", open: Boolean(ui.openRuns[run.run_id]), ontoggle: (event) => {
    const open = event.target.open;
    if (Boolean(ui.openRuns[run.run_id]) === open) return;
    ui.openRuns[run.run_id] = open;
    if (open && run.key && !stepsOf.has(run.key)) {
      stepErrors.delete(run.key);
      api(`/runs/${encodeURIComponent(run.key)}`).then((detail) => {
        stepErrors.delete(run.key);
        stepsOf.set(run.key, detail.steps);
        hooks.redraw();
      }).catch((error) => {
        stepErrors.set(run.key, error.message);
        hooks.redraw();
      });
    }
  } },
    h("summary", {}, phaseChip(phaseOf(run.def)), runLabel(run.label, run.def), runChip(summary?.status ?? run.status), h("span", { class: "muted" }, facts)),
    h("div", { class: "inner" },
      steps
        ? steps.map((step) => {
            const tone = step.status === null ? "run" : step.status === 0 ? "ok" : "bad";
            return h("div", { class: "step", style: `padding-left:${8 + step.depth * 14}px` },
              h("span", { class: `mark ${tone}` }, { ok: "✓", bad: "✗", run: "●" }[tone]), h("span", { class: `kind ${step.kind}` }, step.kind),
              h("span", { class: "name" }, step.name), h("span", { class: "took" }, typeof step.elapsed_ms === "number" ? took(step.elapsed_ms) : live(step.started_at)));
          })
        : stepErrors.has(run.key)
          ? h("p", { class: "field-error", role: "alert" }, `Steps did not load: ${stepErrors.get(run.key)}. Close and reopen the run to retry.`)
          : h("p", { class: "muted tight" }, run.key ? "Loading steps…" : "The run's journal is not on disk yet."),
      href ? h("p", { class: "tight" }, h("a", { href }, "Open the run")) : null));
}

// A small tag for one field value; "after" links to the issue it waits for.
function tag(text, id) {
  return h("span", { class: "chip" }, id ? [text, h("a", { href: `#/issue/${id}` }, id)] : text);
}

function fieldTag(field, value) {
  const text = String(value ?? "");
  if (field === "after") return text ? tag("After ", text) : tag("No dependency");
  // Empty from-values stay a plain chip. priorityChip treats missing as medium.
  if (field === "safety") return text ? safetyChip(text) : tag("no safety");
  // History from before safety keeps its risk rating as it was written.
  if (field === "priority") return text ? priorityChip(text) : tag("no priority");
  return tag(text ? `${field} ${text}` : `no ${field}`);
}

// The tags for the field changes triage made just before a state change.
function groupedTags(fields) {
  const last = Object.fromEntries(fields.map((entry) => [entry.field, entry.to]));
  const tags = [];
  if ("safety" in last) tags.push(fieldTag("safety", last.safety));
  if ("risk" in last) tags.push(fieldTag("risk", last.risk));
  if ("priority" in last) tags.push(fieldTag("priority", last.priority));
  if ("tier" in last || "effort" in last) tags.push(tag([last.tier, last.effort].filter(Boolean).join(" · ") || "no tier"));
  if (last.after) tags.push(fieldTag("after", last.after));
  return tags;
}

// One History row: a run, a message, or a state/field change.
function entryRow({ kind, entry, fields }) {
  if (kind === "run") return h("li", {}, h("span", { class: "pin run" }), h("div", {}, h("time", {}, clock(entry.started_at)), runCard(entry)));
  if (kind === "message") {
    return h("li", {}, h("span", { class: `pin ${entry.by === "agent" ? "agent" : "you"}` }),
      h("div", {}, h("time", {}, clock(entry.at)),
        h("div", { class: `bubble ${entry.by === "agent" ? "agent" : ""}` }, h("header", {}, `${byName(entry.by)} · ${entry.kind}`), prose(entry.text))));
  }
  if (kind === "field") {
    return h("li", {}, h("span", { class: "pin" }),
      h("div", { class: "what" }, fieldTag(entry.field, entry.from), " -> ", fieldTag(entry.field, entry.to),
        h("span", { class: "muted" }, ` · ${byName(entry.by)} · `), h("time", {}, clock(entry.at))));
  }
  const [label, tone] = STATE[entry.to] ?? [entry.to, ""];
  const tags = fields ? groupedTags(fields) : [];
  const note = fields ? stripRatingNote(entry.note) : entry.note;
  return h("li", {}, h("span", { class: `pin ${tone}` }),
    h("div", { class: "what" }, h("strong", {}, label), note ? ` · ${note}` : "", h("span", { class: "muted" }, ` · ${byName(entry.by)} · `), h("time", {}, clock(entry.at)),
      tags.length ? h("div", { class: "tags" }, tags) : null));
}

// How many events stay open at the bottom of History (the latest ones).
const VISIBLE = 3;

// State changes, messages and runs, oldest first. Field changes one actor
// wrote in a settle fold into that state entry (web/lib/settle-fold.js).
// More than three events: the earlier ones sit behind a closed details.
export function timeline(issue) {
  const entries = [
    ...issue.history.map((entry, index) => ({ at: entry.at, order: index, kind: entry.field ? "field" : "state", entry })),
    ...issue.thread.map((entry, index) => ({ at: entry.at, order: index, kind: "message", entry })),
    ...issue.runs.map((entry, index) => ({ at: entry.started_at, order: index, kind: "run", entry })),
  ].sort((a, b) => (a.at === b.at ? 0 : a.at < b.at ? -1 : 1));
  const rows = foldSettle(entries).map(entryRow);
  if (rows.length <= VISIBLE) return h("ul", { class: "feed" }, rows);
  const earlier = rows.slice(0, -VISIBLE);
  const latest = rows.slice(-VISIBLE);
  return h("div", {},
    h("details", { class: "more" },
      h("summary", {}, `${earlier.length} earlier`),
      h("ul", { class: "feed" }, earlier)),
    h("ul", { class: "feed" }, latest));
}
