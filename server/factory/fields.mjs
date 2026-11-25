// One place that records a change to an issue's priority, after, tier,
// effort or risk. Callers pass the actor; they do not write the entry.

import { isPriority, normalizePriority } from "../core/priority.mjs";

// Re-exported so intake.mjs can import this module in place of
// ../core/priority.mjs and stay within the import cap.
export { isPriority, normalizePriority };

const TRACKED = new Set(["priority", "after", "tier", "effort", "risk"]);

export function recordFieldChange(issue, field, to, by) {
  if (!TRACKED.has(field)) return;
  const from = issue[field] ?? "";
  const next = to ?? "";
  if (String(from) === String(next)) return;
  issue[field] = next;
  const note = `${field} ${from} → ${next}`;
  (issue.history ??= []).push({ at: new Date().toISOString(), by, field, from, to: next, note });
}
