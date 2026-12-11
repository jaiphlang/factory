// One place that records a change to an issue's priority, after, tier,
// effort or safety. Callers pass the actor; they do not write the entry.

import { isPriority, normalizePriority } from "../core/priority.mjs";

// Re-exported so intake.mjs can import this module in place of
// ../core/priority.mjs and stay within the import cap.
export { isPriority, normalizePriority };

const TRACKED = new Set(["priority", "after", "tier", "effort", "safety"]);

export function recordFieldChange(issue, field, to, by) {
  if (!TRACKED.has(field)) return;
  const from = issue[field] ?? "";
  const next = to ?? "";
  if (String(from) === String(next)) return;
  issue[field] = next;
  const note = `${field} ${from} → ${next}`;
  // The entry holds text, as the history log does, so a reloaded ledger
  // gives back the same entry (a safety is a number on the issue).
  (issue.history ??= []).push({ at: new Date().toISOString(), by, field, from: String(from), to: String(next), note });
}
