// Shipping: deploying landed work. Only a human (the Ship button) or a Ship
// schedule starts it; nothing ships after a landing. The workflows' `ship`
// def (ship.jh, required) runs on the host worker with the commit to ship:
// the default pulls it into your checkout, and a repository adds its own
// steps, such as a restart or a deploy. It returns {status: shipped |
// refused | failed, commit, steps, reason}.
//
// Shipping is queued: the clone first takes your new commits (a
// fast-forward fails while your branch has commits the clone has not
// taken), then the flow runs. The tick starts each step (`driveShip`) when
// the lane is free, also while the factory is paused, because a human asked
// for it. Only the tick starts lane runs: two at once would both write to
// the clone.

import { retainShipRuns } from "../core/ship-runs.mjs";
import { redactInPlace, redactRun, shipRunsDir } from "../core/ship-env.mjs";
import { clip } from "../core/text.mjs";
import { WorkerBusy } from "../workers/index.mjs";
import { CLONE_WRITERS } from "./clone.mjs";

export const SHIP_DEF = "ship";

// Strips ship_env values from the ledger and from the factory log. Called
// once the factory exists; settings reload replaces store.secretValues.
export function bindSecrets(factory) {
  factory.store.redact = redactInPlace;
  factory.store.secretValues = factory.config.shipSecrets ?? [];
  const bare = factory.log;
  factory.log = (message) => {
    const values = factory.config.shipSecrets ?? [];
    bare(values.length ? redactRun(message, values) : message);
  };
}
// What the Ship button shows under its label: the first line of the ship
// def's description in factory.jh.
export function shipInfo(factory) {
  const described = String(factory.defDescriptions?.[SHIP_DEF] ?? "").split("\n")[0].trim();
  return { def: SHIP_DEF, description: clip(described, 120) || "Runs the workflows' ship flow" };
}

// Ship button or schedule. A ship already queued stays the one that runs.
export async function queueShip(factory, { by = "human", schedule = "" } = {}) {
  if (factory.store.state.pull?.pending) return;
  factory.store.state.pull = { at: new Date().toISOString(), ok: true, error: "", pending: true, by, ...(schedule ? { schedule } : {}) };
  await factory.store.saveState();
}

// The outcome: shipped to a commit with what the steps did, or refused (the
// pull; the steps did not run), or failed (a step, or the flow itself).
// Status, Activity and a schedule's last run all show it.
async function finish(factory, pull, fields, runId = "") {
  factory.repo?.invalidate?.();
  const at = new Date().toISOString();
  const { by = "human", schedule } = pull ?? {};
  const earlier = ships(factory);
  factory.store.state.pull = { at, by, ...(schedule ? { schedule } : {}), pending: false, head: "", steps: "", refused: false, ...fields };
  if (fields.ok && fields.head) recordShip(factory, earlier, { commit: fields.head, at, carried: pull?.carrying ?? null });
  await factory.store.saveState();
  const note = fields.ok
    ? `shipped to ${fields.head.slice(0, 10)}${fields.steps ? `: ${clip(fields.steps.replace(/\s*\n\s*/g, "; "), 200)}` : ""}`
    : `ship ${fields.refused ? "refused" : "failed"}: ${clip(fields.error, 200)}`;
  await factory.store.logDispatch({ at, kind: "ship", by, note });
  factory.log(note);
  if (schedule) await factory.settleScheduled({ schedule, run_id: runId }, fields.ok ? "succeeded" : fields.refused ? "refused" : "failed", note);
  // The journal is already on disk. Redact it now; retention deletes it later.
  if (factory.config?.stateDir) {
    try {
      retainShipRuns(shipRunsDir(factory.config.stateDir), { values: factory.config.shipSecrets ?? [] });
    } catch (error) {
      factory.log(`could not redact ship runs: ${error.message}`);
    }
  }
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
    if (problem) {
      await finish(factory, pull, { ok: false, refused: true, error: `the factory's clone cannot take your new commits: ${problem}` });
    } else if (factory.needsDef("sync")) {
      await factory.startSync({ by: pull.by ?? "human" });
    }
    return;
  }
  // Shipping stays queued until the workflows have the ship def; the status says why.
  if (!factory.needsDef(SHIP_DEF)) return;
  // What this ship carries: the commits your checkout does not have yet.
  pull.carrying = factory.repo.aheadCommits?.() ?? [];
  const commit = factory.repo.head();
  try {
    await factory.dispatch(SHIP_DEF, { commit, target: factory.config.workspace, branch: factory.baseBranch }, {
      by: pull.by ?? "human", lane: true, commit, ...(pull.schedule ? { schedule: pull.schedule } : {}),
    });
  } catch (error) {
    // A busy worker takes it on a later tick.
    if (error instanceof WorkerBusy) throw error;
    await finish(factory, pull, { ok: false, refused: false, error: `the ship could not start: ${error.message}` });
    return;
  }
  // Pending until the run is active, so the outcome is never read in between.
  pull.pending = false;
  await factory.store.saveState();
}

function hidden(factory, text) {
  return redactRun(text, factory.config?.shipSecrets ?? []);
}

// What the run says: shipped with its steps, refused (nothing changed) or
// failed (a step, or the flow itself).
function outcome(factory, entry, run, status, text) {
  text = hidden(factory, text);
  if (status !== "succeeded") return { ok: false, refused: false, error: clip(text, 1500) || `ship ${status}` };
  let result;
  try {
    result = JSON.parse(run.result_text);
  } catch {
    return { ok: false, refused: false, error: `the ship run returned no JSON result: ${clip(hidden(factory, String(run.result_text ?? "")), 300)}` };
  }
  const reason = clip(hidden(factory, String(result?.reason ?? "").trim()), 1500);
  const kind = String(result?.status ?? "");
  if (kind === "refused") return { ok: false, refused: true, error: reason || "the ship flow refused and gave no reason" };
  if (kind === "failed") return { ok: false, refused: false, error: reason || "the ship flow failed and gave no reason" };
  if (kind !== "shipped") return { ok: false, refused: false, error: `the ship flow returned an unknown status: ${clip(kind, 60) || "none"}` };
  const steps = Array.isArray(result.steps) ? result.steps.map((step) => String(step).trim()).filter(Boolean).join("\n") : String(result.steps ?? "").trim();
  const head = hidden(factory, String(result.commit ?? "")) || String(entry.commit ?? "");
  return { ok: true, error: "", head, steps: clip(hidden(factory, steps), 1500) };
}

export async function settleShip(factory, entry, run, status, text) {
  const { carrying } = factory.store.state.pull ?? {};
  await finish(factory, { by: entry.by, schedule: entry.schedule, carrying }, { def: entry.def, ...outcome(factory, entry, run, status, text) }, entry.run_id);
}

// ---- what shipped -----------------------------------------------------------
// Shipped is derived, never stored on an issue: each ship records its commit
// and time, and a landed issue is shipped once its commit is in a ship's
// commit (git ancestry). The issues it carried are kept for the Floor's line.

const MAX_SHIPS = 200;

function recordShip(factory, earlier, { commit, at, carried }) {
  const landed = Array.isArray(carried)
    ? [...carried].reverse().flatMap((sha) => factory.store.listIssues().filter((issue) => issue.commit === sha).map((issue) => issue.id))
    : null;
  factory.store.state.ships = [...earlier, { commit, at, ...(landed ? { issues: landed, commits: carried.length } : {}) }].slice(-MAX_SHIPS);
}

// The recorded ships, oldest first. A ledger from before ships were
// recorded counts its last successful pull as one.
export function ships(factory) {
  const state = factory.store.state;
  if (state.ships?.length) return state.ships;
  const pull = state.pull;
  return pull?.ok && pull.head && !pull.pending ? [{ commit: pull.head, at: pull.at }] : [];
}

export const lastShip = (factory) => ships(factory).at(-1) ?? null;

// For each landed commit, the first ship that carried it: { commit, at }.
// Each ship's commits are read from git once.
export function shippedMarks(factory, issues = factory.store.listIssues()) {
  factory.shipRanges ??= new Map();
  const marks = new Map();
  const commits = new Set(issues.map((issue) => issue.commit).filter(Boolean));
  let previous = "";
  for (const ship of ships(factory)) {
    const key = `${previous}..${ship.commit}`;
    if (!factory.shipRanges.has(key)) factory.shipRanges.set(key, new Set(factory.repo.commitsBetween?.(previous, ship.commit) ?? []));
    for (const sha of factory.shipRanges.get(key)) {
      if (commits.has(sha) && !marks.has(sha)) marks.set(sha, { commit: ship.commit, at: ship.at });
    }
    previous = ship.commit;
  }
  return marks;
}

// How many landed issues the next ship carries. With no ship recorded, the
// landed issues among the commits your checkout does not have.
export function landedWaiting(factory, issues = factory.store.listIssues()) {
  const landed = issues.filter((issue) => issue.state === "done" && issue.commit);
  if (!ships(factory).length) {
    const ahead = new Set(factory.repo.aheadCommits());
    return landed.filter((issue) => ahead.has(issue.commit)).length;
  }
  const marks = shippedMarks(factory, landed);
  return landed.filter((issue) => !marks.has(issue.commit)).length;
}
