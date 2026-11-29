// Who cancelled a run, and why. Every cancel names both: a call without a
// caller throws, so no cancel is silent. The entry keeps `{caller, reason}`;
// an older entry holding a plain string is read as the caller alone.

import { isPerson } from "./actor.mjs";

export function cancelledBy(entry) {
  const value = entry?.cancelled_by;
  if (!value) return null;
  if (typeof value === "string") return { caller: value, reason: "" };
  return { caller: String(value.caller ?? ""), reason: String(value.reason ?? "") };
}

export function cancelCaller(entry) {
  return cancelledBy(entry)?.caller ?? "";
}

// Whether a person (or a token acting for one) cancelled the run.
export const cancelledByPerson = (entry) => isPerson(cancelCaller(entry));

// Records the cancel on the entry and logs one line naming caller and reason.
export function recordCancel(entry, { caller, reason } = {}, log) {
  if (!caller || typeof caller !== "string") throw new Error("a cancel needs a caller");
  if (!reason || typeof reason !== "string") throw new Error(`a cancel needs a reason (caller: ${caller})`);
  entry.cancelled_by = { caller, reason };
  log?.(`cancel: ${caller} cancelled ${entry.def ?? "run"} run ${String(entry.run_id ?? "").slice(0, 8)}${entry.issue ? ` of ${entry.issue}` : ""}: ${reason}`);
}
