// Storing a built patch on its issue, and the paths its kind may not change.
// Settling (settle.mjs) and the budget stop (budget.mjs) share these.

import { PATCH_SHOW_LIMIT, forbiddenForFlows, forbiddenForChange, patchFileSizes } from "../core/patch.mjs";

// Where init puts the workflows; the "flows" setting can move them.
export const DEFAULT_FLOWS = ".jaiph/factory/flows";

// Stores `text` as the issue's current patch with the facts read from it.
export async function recordPatch(factory, issue, text, facts, { stage, base_sha, check, run_id, bytes }) {
  await factory.store.savePatch(issue.id, text);
  issue.patch = {
    stage,
    base_sha,
    files: facts.paths.length,
    insertions: facts.insertions,
    deletions: facts.deletions,
    paths: facts.paths.slice(0, 200),
    check,
    id: facts.id,
    change_id: facts.change,
    run_id,
    // Too large to show by default: the page says so and offers it anyway.
    oversize: bytes > PATCH_SHOW_LIMIT
      ? { bytes, limit: PATCH_SHOW_LIMIT, largest: patchFileSizes(text).slice(0, 3) }
      : null,
  };
}

// The paths of a patch that the issue's kind may not change: .jaiph/ for an
// ordinary issue, anything but the workflows for a workflow edit.
export function forbiddenPaths(factory, issue, facts) {
  const flowsRel = factory.config?.flowsRel ?? DEFAULT_FLOWS;
  return issue.type === "flows" ? forbiddenForFlows(facts.paths, flowsRel) : forbiddenForChange(facts.paths);
}
