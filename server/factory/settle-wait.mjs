// A result that lands on the clone waits for a running writer first. A save
// from the UI can be committing when an Integrate, sync or undo finishes;
// settling then would see the writer's staged files as stray changes. The
// run stays active (so a restart settles it again) until no writer is left.
// A writer that never ends holds it for stall_minutes, then it settles as
// it is, and Activity says so once. The same file holds the other two waits
// of settling: a copy that is not whole yet, and the message for a patch that
// never came.

import { existsSync } from "node:fs";
import { join } from "node:path";

import { CLONE_WRITERS } from "./clone.mjs";

const LANDS = ["sync", "undo", "revert"];

function lands(entry) {
  return Boolean(entry.batch) || LANDS.includes(entry.def);
}

// True while the entry's result should stay unsettled.
export async function waitsForWriter(factory, entry) {
  if (!lands(entry) || entry.validates) return false;
  const writer = factory.store.state.active.find((item) => item.run_id !== entry.run_id && CLONE_WRITERS.includes(item.def));
  if (!writer) return false;
  const limit = (factory.policy?.stall_minutes ?? 60) * 60000;
  const since = Date.parse(entry.writer_wait_since ?? "");
  if (Number.isNaN(since)) {
    entry.writer_wait_since = new Date().toISOString();
    await factory.store.saveState();
    return true;
  }
  if (Date.now() - since < limit) return true;
  if (!entry.writer_wait_logged) {
    entry.writer_wait_logged = true;
    await factory.store.saveState();
    await factory.store.logDispatch({ at: new Date().toISOString(), kind: "integrate", by: "factory", note: `${writer.def} has held the clone for over ${Math.round(limit / 60000)} minutes; settling ${entry.batch ? entry.batch.join(", ") : entry.def} without waiting for it` });
  }
  return false;
}

// A finished run's copy is not whole yet (its worker may still be writing
// the artifacts, or the copy was cut short). The run stays active and is
// pulled again on the next tick; returns true to wait. After
// INCOMPLETE_TICKS in a row it settles with what it has, which fails the
// build with the improved message when the patch is really missing.
const INCOMPLETE_TICKS = 5;

export function copyIncomplete(factory, entry) {
  const counts = (factory.incompleteCopies ??= new Map());
  const count = (counts.get(entry.run_id) ?? 0) + 1;
  if (count >= INCOMPLETE_TICKS) {
    counts.delete(entry.run_id);
    factory.log(`the copy of run ${entry.run_id} is still incomplete after ${count} tries; settling with what arrived`);
    return false;
  }
  counts.set(entry.run_id, count);
  factory.log(`the copy of finished run ${entry.run_id} is not complete yet (try ${count}); pulling again`);
  return true;
}

// Where takePatch looked for a missing artifact, for the message.
export function whereLooked(factory, key, run, artifact) {
  if (!key) return `No run directory was found for run ${run.run_id}.`;
  const path = factory.runs.resolve?.(key);
  if (!path) return `Looked in run directory ${key}, which does not exist here.`;
  const has = existsSync(join(path, "artifacts"));
  return `Looked in run directory ${key}, which exists; its artifacts folder ${has ? `exists but has no ${artifact}` : "does not exist"}.`;
}
