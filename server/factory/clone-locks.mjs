// Locks a killed git left in the factory's clone (core/git.mjs removes them;
// at start, repo.mjs removes them all, before any run is alive).

import { join } from "node:path";

import { clearLocks } from "../core/git.mjs";
import { CLONE_WRITERS } from "./clone.mjs";

// A lock in the clone older than this, with no run writing there, was left
// by a git that was killed: nothing else would hold it that long.
export const STALE_LOCK_MS = 2 * 60 * 1000;

// A run that writes to the clone is active, so a save is refused
// (saveFiles in clone.mjs). Narrower than laneBusy: Integrate holds the lane,
// but a save does not wait for it.
export function cloneWriting(factory) {
  return factory.store.state.active.some((entry) => CLONE_WRITERS.includes(entry.def));
}

// Removes such locks, each with one line in Activity. Every write to the
// clone is a CLONE_WRITERS run or the factory's own git, which runs
// synchronously and so never overlaps this check.
export async function clearStaleLocks(factory, now = Date.now()) {
  if (!factory.config.cloneDir || factory.store.state.active.some((entry) => CLONE_WRITERS.includes(entry.def))) return [];
  const removed = clearLocks(join(factory.config.cloneDir, ".git"), factory.repo.branch, STALE_LOCK_MS, now);
  for (const name of removed) {
    const note = `removed a stale .git/${name} from the factory's clone: no run was writing there, so a git that was stopped left it`;
    factory.log(note);
    await factory.store.logDispatch({ at: new Date(now).toISOString(), kind: "watchdog", by: "watchdog", note });
  }
  return removed;
}
