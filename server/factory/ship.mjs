// Shipping: bringing landed work to your checkout. Only a human (the Ship
// button) or a Ship schedule starts it; nothing ships after a landing. The
// workflows' `ship` def (ship.jh) runs on the host worker: the pull, then
// the repository's own steps, such as a restart or a deploy. Workflows
// without it fall back to pull_into, the pull alone.
//
// Shipping is queued: the clone first takes your new commits (a
// fast-forward fails while your branch has commits the clone has not
// merged), then the flow runs. The tick starts each step (`driveShip`) when
// the lane is free, also while the factory is paused, because a human asked
// for it. Only the tick starts lane runs: two at once would both write to
// the clone.

import { clip } from "../core/text.mjs";
import { CLONE_WRITERS } from "./clone.mjs";

export const SHIP_DEF = "ship";
// The def that ships when the workflows have no ship def.
const FALLBACK_DEF = "pull_into";

export const isShipDef = (def) => def === SHIP_DEF || def === FALLBACK_DEF;

// The def that ships: the workflows' ship, else pull_into.
export function shipDef(factory) {
  return Object.hasOwn(factory.defParams ?? {}, SHIP_DEF) ? SHIP_DEF : FALLBACK_DEF;
}

// What the Ship button shows under its label: the first line of the ship
// def's description in factory.jh, or what the fallback does.
export function shipInfo(factory) {
  const def = shipDef(factory);
  const described = def === SHIP_DEF ? String(factory.defDescriptions?.[SHIP_DEF] ?? "").split("\n")[0].trim() : "";
  return { def, description: clip(described, 120) || "Fast-forwards your checkout" };
}

// Ship button or schedule. A ship already queued stays the one that runs.
export function queueShip(factory, { by = "human", schedule = "" } = {}) {
  if (factory.store.state.pull?.pending) return;
  factory.store.state.pull = { at: new Date().toISOString(), ok: true, error: "", pending: true, by, ...(schedule ? { schedule } : {}) };
  factory.store.saveState();
}

// The outcome: shipped to a commit with what the steps did, or refused (the
// pull; the steps did not run), or failed (a step, or the flow itself).
// Status, Activity and a schedule's last run all show it.
function finish(factory, pull, fields, runId = "") {
  const at = new Date().toISOString();
  const { by = "human", schedule } = pull ?? {};
  factory.store.state.pull = { at, by, ...(schedule ? { schedule } : {}), pending: false, head: "", steps: "", refused: false, ...fields };
  factory.store.saveState();
  const note = fields.ok
    ? `shipped to ${fields.head.slice(0, 10)}${fields.steps ? `: ${clip(fields.steps.replace(/\s*\n\s*/g, "; "), 200)}` : ""}`
    : `ship ${fields.refused ? "refused" : "failed"}: ${clip(fields.error, 200)}`;
  factory.store.logDispatch({ at, kind: "ship", by, note });
  factory.log(note);
  if (schedule) factory.settleScheduled({ schedule, run_id: runId }, fields.ok ? "succeeded" : fields.refused ? "refused" : "failed", note);
}

export async function driveShip(factory) {
  const pull = factory.store.state.pull;
  if (!pull?.pending) return;
  const needsSync = factory.repo.needsSync();
  // Taking your commits writes the clone, so it waits for the whole lane,
  // review included; shipping waits only for writers and a ship in flight.
  if (needsSync ? factory.laneBusy() : factory.store.state.active.some((entry) => CLONE_WRITERS.includes(entry.def))) return;
  if (needsSync) {
    const problem = factory.syncProblem();
    // A conflict an agent is resolving: shipping waits for the resolution
    // to land and then goes on by itself.
    const resolving = problem ? factory.conflictIssue() : null;
    if (resolving) {
      if (pull.waiting !== resolving.id) {
        pull.waiting = resolving.id;
        factory.store.saveState();
      }
    } else if (problem) {
      finish(factory, pull, { ok: false, refused: true, error: `the factory's clone cannot take your new commits: ${problem}` });
    } else if (factory.needsDef("sync")) {
      await factory.dispatch("sync", { upstream: factory.config.workspace, branch: factory.baseBranch }, { by: pull.by ?? "human", lane: true });
    }
    return;
  }
  const def = shipDef(factory);
  // Shipping stays queued until the workflows have a def for it; the status says why.
  if (!factory.needsDef(def)) return;
  pull.pending = false;
  factory.store.saveState();
  await factory.dispatch(def, { target: factory.config.workspace, branch: factory.baseBranch }, {
    by: pull.by ?? "human", lane: true, ...(pull.schedule ? { schedule: pull.schedule } : {}),
  });
}

// What the run says. pull_into fails when it refuses; the ship flow returns
// its refusal, so a failed ship run is a failed step or flow.
function outcome(entry, run, status, text) {
  if (status !== "succeeded") {
    const refused = entry.def === FALLBACK_DEF && status === "failed";
    return { ok: false, refused, error: clip(text, 1500) || `${entry.def} ${status}` };
  }
  let result;
  try {
    result = JSON.parse(run.result_text);
  } catch {
    return { ok: false, error: `the ${entry.def} run returned no JSON result: ${clip(String(run.result_text ?? ""), 300)}` };
  }
  if (result?.refused) return { ok: false, refused: true, error: clip(String(result.refused), 1500) };
  return { ok: true, error: "", head: String(result?.head ?? ""), steps: clip(String(result?.steps ?? "").trim(), 1500) };
}

export function settleShip(factory, entry, run, status, text) {
  finish(factory, { by: entry.by, schedule: entry.schedule }, { def: entry.def, ...outcome(entry, run, status, text) }, entry.run_id);
}
