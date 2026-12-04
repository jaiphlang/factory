// Settling the agent review: the review record a result becomes, and where
// the patch goes next. A topic: settle.mjs calls it as factory.settleReview.

import { takeKeyChanges } from "../core/patch.mjs";
import { statusOf } from "./stages.mjs";

// The files the reviewing agent marked as key, for display only: at most 5,
// each a path the patch really changes, with a short note. Anything else
// the agent returned is dropped.
export function reviewHighlights(raw, paths) {
  let list = raw;
  if (typeof raw === "string") {
    try {
      list = JSON.parse(raw || "[]");
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];
  const changed = new Set(paths);
  const seen = new Set();
  const out = [];
  for (const entry of list) {
    if (out.length === 5) break;
    if (!entry || typeof entry !== "object" || typeof entry.path !== "string" || typeof (entry.note ?? "") !== "string") continue;
    if (!changed.has(entry.path) || seen.has(entry.path)) continue;
    seen.add(entry.path);
    const note = (entry.note ?? "").replace(/\s+/g, " ").trim();
    out.push({ path: entry.path, note: note.length > 300 ? `${note.slice(0, 299)}…` : note });
  }
  return out;
}

// The review record a result becomes. `status` is approve, reject or
// unsure (core/status.mjs).
export function reviewFrom(result, paths, run, patch = {}) {
  return {
    status: statusOf("review", result),
    reason: String(result.reason ?? "").trim(),
    summary: String(result.summary ?? ""),
    notes: String(result.notes ?? ""),
    conflicts: String(result.conflicts ?? "none"),
    highlights: reviewHighlights(result.highlights, paths),
    run_id: run.run_id,
    // The change this review judged (core/patch.mjs).
    change_id: patch.change_id ?? "",
    patch_id: patch.id ?? "",
  };
}

// The agent review of the builder's patch. Its status, notes and scores
// are what the gates and the human review see: approve with the gates
// satisfied makes the patch approved, waiting for Integrate; reject goes
// back to its builder; unsure, or anything a gate holds, waits for a
// person in Review.
export async function settleReview(factory, issue, result, run) {
  const patch = issue.patch ?? {};
  issue.review = reviewFrom(result, patch.paths ?? [], run, { id: patch.id, change_id: patch.change_id });
  issue.key_changes = takeKeyChanges(issue.key_changes, result, (await factory.store.readPatch?.(issue.id)) ?? "", "review");
  factory.scoreReview(issue, result);
  if (await factory.sendBack(issue)) return;
  await factory.landOrReview(issue, {
    id: patch.id ?? "",
    change: patch.change_id ?? "",
    paths: patch.paths ?? [],
    lines: (patch.insertions ?? 0) + (patch.deletions ?? 0),
    malformed: "",
  });
}
