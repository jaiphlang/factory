// The one way the factory cancels a run: it records who and why on the entry,
// logs one line, then asks the worker. Settling reads `cancelled_by`
// (settle.mjs): a person's cancel waits for them, the budget's and the
// doctor's have their own handling, any other factory cancel goes back in line.

import { cancelCaller, cancelledBy, recordCancel } from "../core/cancel.mjs";

// Marks an entry cancelled without calling the worker (the caller does it).
export async function markCancelled(factory, entry, who) {
  recordCancel(entry, who, (line) => factory.log?.(line));
  await factory.store.saveState?.();
}

// Marks the entry, then cancels the run through its worker. `tolerate` gets
// a worker error and returns true when it should be ignored.
export async function cancelRun(factory, entry, who, tolerate = () => false) {
  await markCancelled(factory, entry, who);
  try {
    await factory.workers.byRun(entry).cancel(entry.run_id);
  } catch (error) {
    if (!tolerate(error)) throw error;
  }
}

// Callers whose cancels settle in their own way: a person's waits for them,
// the budget's is a failure, the doctor's and the watchdog's follow their finding.
const OWN_SETTLEMENT = ["human", "budget", "doctor", "watchdog"];

// A cancelled run the factory stopped for another reason, or one nobody
// named, was not the issue's fault: it goes back in line. A missing
// `cancelled_by` is logged, since every cancel is meant to name its caller.
export function cutOffByFactory(factory, entry) {
  const who = cancelledBy(entry);
  if (!who) {
    factory.log?.(`settle: run ${String(entry.run_id).slice(0, 8)} was cancelled with no caller recorded; settling it as interrupted`);
    return true;
  }
  return !OWN_SETTLEMENT.includes(cancelCaller(entry));
}
