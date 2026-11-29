// The sync hold: your branch has commits the clone has not taken, and the
// sync that should take them stopped (unresolved: a conflict recover could
// not resolve; or failed). Until a person retries it (with a note for the
// agent, POST /api/clone/sync) or your branch moves, nothing integrates or
// lands. laneHeld is that stop; the tick reads it into the scheduler's state
// (state.mjs), which holds approved patches behind it.

// Station keys the hold is shown on: Integrate, where landing happens.
export const HOLD_STATIONS = ["integrate"];

// True when merging and landing must wait. syncProblem first: it reads the
// stored sync record and calls git only after a failed sync, while
// needsSync always calls git. This runs for every waiting issue on every
// tick and API read.
export function laneHeld(factory) {
  return Boolean(factory.syncProblem?.()) && Boolean(factory.repo?.needsSync?.());
}

// The sentence for the hold.
export function syncHoldText(factory) {
  const branch = factory.baseBranch || "main";
  const record = factory.store.state.sync ?? {};
  const why = record.status === "unresolved"
    ? `taking your ${branch} stopped on a conflict the agent could not resolve`
    : `taking your ${branch} failed`;
  return `Merging and landing wait: ${why}. Retry the sync, with a note for the agent if it helps.`;
}

// What /api/status gives the Floor: the hold sentence, on the Integrate
// station. Null when the lane is not held.
export function laneHoldStatus(factory) {
  if (!laneHeld(factory)) return null;
  return { text: syncHoldText(factory), stations: HOLD_STATIONS };
}
