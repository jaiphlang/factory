// A result that lands on the clone waits for a running writer first. A save
// from the UI can be committing when an Integrate, sync or undo finishes;
// settling then would see the writer's staged files as stray changes. The
// run stays active (so a restart settles it again) until no writer is left.
// A writer that never ends holds it for stall_minutes, then it settles as
// it is, and Activity says so once.

import { CLONE_WRITERS } from "./clone.mjs";

const LANDS = ["sync", "undo", "revert"];

function lands(entry) {
  return Boolean(entry.batch) || LANDS.includes(entry.def);
}

// True while the entry's result should stay unsettled.
export function waitsForWriter(factory, entry) {
  if (!lands(entry) || entry.validates) return false;
  const writer = factory.store.state.active.find((item) => item.run_id !== entry.run_id && CLONE_WRITERS.includes(item.def));
  if (!writer) return false;
  const limit = (factory.policy?.stall_minutes ?? 60) * 60000;
  const since = Date.parse(entry.writer_wait_since ?? "");
  if (Number.isNaN(since)) {
    entry.writer_wait_since = new Date().toISOString();
    factory.store.saveState();
    return true;
  }
  if (Date.now() - since < limit) return true;
  if (!entry.writer_wait_logged) {
    entry.writer_wait_logged = true;
    factory.store.saveState();
    factory.store.logDispatch({ at: new Date().toISOString(), kind: "integrate", by: "factory", note: `${writer.def} has held the clone for over ${Math.round(limit / 60000)} minutes; settling ${entry.batch ? entry.batch.join(", ") : entry.def} without waiting for it` });
  }
  return false;
}
