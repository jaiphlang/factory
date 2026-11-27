// The watchdog: a deterministic check at the end of every tick, so nothing
// stays stuck without a word. It reads each run in flight from its journal
// and the ledger's issues, fixes what it can with no agent, and keeps what
// needs a diagnosis as typed symptoms (factory.symptoms()) for the doctor.
//
// Fixes: an issue in flight with no run goes back in line; a run whose
// worker is gone is cleared and its issue goes back in line; a worker that
// exited and whose own restart failed is started again. Each fix is one
// sentence in Activity and on the issue. A fix counts on the issue
// (`interventions`); the third in a row goes to attention instead.
//
// Budgets: a run past its stage's budget_<stage>_minutes in the
// workflows' lib/agents.jh is stopped and its issue waits for a person
// (budget.mjs).
//
// Symptoms: a run with no sign of life for policy.stall_minutes (while its
// agent is at work, no output and no heartbeat reporting that much silence;
// otherwise no new event in its journal; never while it waits for a check
// slot, and from the end of that wait), a run past its stage's time
// limit, a worker that cannot be started, work waiting with nothing running
// and no reason, and the same tick error repeating (which tick-error.mjs
// turns into one issue). A stalled or overtime run of an
// issue then goes to the doctor (doctor.mjs).
//
// After the machine slept (pause.mjs), no run or idle symptom is raised
// until a grace period has passed; a run's silence then counts from there,
// and stage deadlines and the other timers move on by the sleep. So no
// silence a symptom reports overlaps a pause, and the doctor never gets one.

import { explainError } from "../core/explain.mjs";
import { clip } from "../core/text.mjs";
import { forgetOutput, lastOutput, lastWait } from "./liveness.mjs";
import { describePause, inGrace, notePause, pausedWithin, resumedAt } from "./pause.mjs";
import { runKey } from "./run-dir.mjs";
import { STAGES, stageKey, stageLabel } from "./stages.mjs";
import { REPEAT_MS } from "./tick-error.mjs";

// The note of a run waiting for a check slot, for /api/status (liveness.mjs).
export { checkWait } from "./liveness.mjs";

export const SYMPTOMS = ["stalled", "overtime", "worker_down", "queue_idle", "lane_idle", "tick_error"];
// How long a run may take, per stage, before it is flagged.
export const STAGE_LIMIT_MINUTES = { triage: 30, build: 180, review: 60, check: 60, land: 20 };
// Fixes on one issue before the next problem goes to a human.
export const MAX_INTERVENTIONS = 2;
// policy.stall_minutes when a factory has none (config.mjs has the same).
const DEFAULT_STALL_MINUTES = 60;
// An issue in flight with no run, for this long, is an orphan. Longer than a
// tick, so a start that is still being recorded is never taken for one.
export const ORPHAN_GRACE_MS = 60_000;
const REVIVE_MS = 60_000;
// jaiph's own warning while an agent prints nothing, every few minutes:
// "prompt claude: no new output for 183s". It is not activity.
const HEARTBEAT = /no new output for (\d+)\s*s\b/i;
const DURING = Object.fromEntries(Object.entries(STAGES).map(([stage, { during }]) => [during, stage]));

const minutes = (ms) => Math.max(1, Math.round(ms / 60000));
const short = (runId) => String(runId).slice(0, 8);

function stateOf(factory) {
  factory.watchdogState ??= { symptoms: [], since: new Map(), told: new Map(), journals: new Map(), revived: new Map(), waits: new Map(), tick: null, pauses: [] };
  factory.watchdogState.waits ??= new Map();
  return factory.watchdogState;
}

// When the run last did something, from its journal events. A heartbeat is
// not activity: a hung agent writes one every few minutes. The heartbeats
// since the last real event give the agent's own count of silent seconds;
// a count that grows is evidence of a stall.
export function journalActivity(events) {
  let last = null;
  let beats = [];
  let beatAt = null;
  let prompts = 0;
  for (const event of events) {
    if (event.type === "PROMPT_START") prompts += 1;
    if (event.type === "PROMPT_END") prompts = Math.max(0, prompts - 1);
    const beat = event.type === "LOGWARN" ? HEARTBEAT.exec(String(event.message ?? "")) : null;
    if (beat) {
      beats.push(Number(beat[1]));
      beatAt = event.ts;
    } else {
      last = event;
      beats = [];
    }
  }
  return {
    last_at: last ? Date.parse(last.ts) || null : null,
    silent_s: beats.at(-1) ?? 0,
    beat_at: beats.length ? Date.parse(beatAt) || null : null,
    growing: beats.length >= 2 && beats.at(-1) > beats.at(-2),
    // Between PROMPT_START and PROMPT_END: an agent at work, which writes
    // no event while it prints.
    prompting: prompts > 0,
    tail: events.slice(-8).map((event) => clip(`${event.ts ?? ""} ${event.type ?? ""} ${event.message ?? event.name ?? ""}`.trim(), 300)),
  };
}

// One sentence in Activity, and on the issue when there is one.
function tell(factory, issue, text) {
  factory.store.logDispatch({ at: new Date().toISOString(), kind: "watchdog", issue: issue?.id ?? "", by: "watchdog", note: text });
  if (issue) factory.store.say(issue, "watchdog", "comment", text);
  factory.log(`watchdog: ${issue ? `${issue.id}: ` : ""}${text}`);
}

// One fix on an issue: counted, until the count is used up; then the issue
// goes to attention instead, and nothing more is done. `why` is what went
// wrong, as a clause; `more` follows the message then. Returns whether the
// fix may go ahead.
export function intervene(factory, issue, stage, why, more = "") {
  const key = stageKey(stage);
  const count = issue.interventions ?? 0;
  if (count >= MAX_INTERVENTIONS) {
    factory.needsAttention(issue, STAGES[key].from,
      `${why} after ${count} fixes in a row, so the watchdog stopped and left it for you to retry or reject.${more ? `\n\n${more}` : ""}`,
      `the watchdog stopped after ${count} fixes in a row`);
    return false;
  }
  issue.interventions = count + 1;
  return true;
}

// Puts an issue whose run is gone back where its stage starts, with one
// sentence: `why`, then what the watchdog did (`did`). A landing may have
// committed before it stopped, so it waits for a human instead.
function requeue(factory, issue, stage, why, did = "put it back in line") {
  const key = stageKey(stage);
  if (key === "land") {
    factory.needsAttention(issue, STAGES.land.from, `${why}, and the landing may have committed, so check the clone, then retry or reject.`, "the watchdog found the landing without its run");
    return;
  }
  if (!intervene(factory, issue, key, why)) return;
  factory.store.transition(issue, STAGES[key].from, "watchdog", `${why}, so the watchdog ${did} (fix ${issue.interventions} of ${MAX_INTERVENTIONS}).`);
}

// Whether `id` has held since at least `ms` ago. Conditions not seen in a
// pass are forgotten at its end (see watch).
function held(state, seen, id, now, ms) {
  seen.add(id);
  if (!state.since.has(id)) state.since.set(id, now);
  return now - state.since.get(id) >= ms;
}

function orphans(factory, state, seen, now) {
  // An Integrate run holds every issue of its batch.
  const running = new Set(factory.store.state.active.flatMap((entry) => [entry.issue, ...(entry.batch ?? [])]).filter(Boolean));
  for (const issue of factory.store.listIssues()) {
    const stage = DURING[issue.state];
    if (!stage || running.has(issue.id)) continue;
    const id = `orphan:${issue.id}`;
    if (!held(state, seen, id, now, ORPHAN_GRACE_MS)) continue;
    state.since.delete(id);
    requeue(factory, issue, stageKey(stage), `The issue was ${issue.state} with no ${stageLabel(stage)} run in flight`);
  }
}

// Runs whose worker is gone for good: a retired container that exited with
// no restart coming. The worker that takes new runs is started again instead.
function staleRuns(factory) {
  const current = factory.workers.current();
  for (const entry of [...factory.store.state.active]) {
    const worker = factory.workers.byRun(entry);
    if (!worker?.down || current.includes(worker)) continue;
    factory.store.removeActive(entry.run_id);
    const issue = entry.issue ? factory.store.getIssue(entry.issue) : null;
    const why = `The worker running ${entry.def} run ${short(entry.run_id)} is gone`;
    if (issue && entry.stage && issue.state === STAGES[stageKey(entry.stage)]?.during) requeue(factory, issue, entry.stage, why, "cleared the run and put the issue back in line");
    else tell(factory, null, `${why}, so the watchdog cleared the run.`);
  }
}

// A worker that exited and whose own restart failed is started again, at
// most once a minute. One that still does not start is a symptom.
async function revive(factory, state, symptoms, now) {
  for (const worker of factory.workers.current()) {
    if (!worker.down) continue;
    const last = state.revived.get(worker.role) ?? { at: -Infinity, error: worker.startError };
    if (now - last.at >= REVIVE_MS) {
      try {
        await worker.start();
        state.revived.delete(worker.role);
        tell(factory, null, `The ${worker.label} stopped and its own restart failed, so the watchdog started it again.`);
        continue;
      } catch (error) {
        state.revived.set(worker.role, { at: now, error: error.message });
      }
    }
    const error = state.revived.get(worker.role)?.error ?? last.error;
    symptoms.push({ type: "worker_down", worker: worker.role, text: `The ${worker.label} is down and does not start: ${explainError(error || "it gave no reason").sentence}` });
  }
}

// The journal and output of each run in flight: no sign of life for too
// long, or past its stage's time limit. Silence counts from the end of the last grace
// period at the earliest, and a pause does not count against the time
// limit. A heartbeat's own count may include a pause, so one whose silence
// began before stall checks resumed is no evidence. Returns the runs over
// their time budget (budget.mjs); neither a pause nor a wait for a check
// slot counts against a budget.
function runs(factory, state, symptoms, now) {
  const over = [];
  const limit = (factory.policy.stall_minutes ?? DEFAULT_STALL_MINUTES) * 60000;
  const { pauses } = state;
  const checking = !inGrace(pauses, now);
  const resumed = resumedAt(pauses, now);
  for (const entry of factory.store.state.active) {
    const cached = state.journals.get(entry.run_id) ?? { stamp: "", activity: null };
    const key = runKey(factory, entry.run_id, entry);
    const journal = key ? factory.runs.journal(key, cached.stamp) : null;
    if (journal?.events) state.journals.set(entry.run_id, { stamp: journal.stamp, activity: journalActivity(journal.events) });
    const activity = state.journals.get(entry.run_id)?.activity ?? null;
    // Looked at every pass, so the doctor's window has a last look.
    const printed = lastOutput(factory, entry.run_id, now);
    // Waiting for a check slot is not silence; it ends at the last look
    // that saw the wait.
    const waited = lastWait(factory, entry.run_id);
    const span = state.waits.get(entry.run_id) ?? { ms: 0, last: null };
    if (waited === now) {
      if (span.last !== null) span.ms += now - span.last;
      span.last = now;
    } else {
      span.last = null;
    }
    state.waits.set(entry.run_id, span);
    // A remote run whose worker does not answer is not silent: remote-lost.mjs ends it.
    if (!checking || factory.remoteMisses?.has(entry.run_id)) continue;
    const started = Date.parse(entry.started_at) || now;
    const beats = activity?.silent_s && (activity.beat_at ?? now) - activity.silent_s * 1000 >= resumed;
    let from = Math.max(activity?.last_at ?? started, resumed, waited ?? -Infinity);
    let quiet = Math.max(now - from, beats && activity.growing ? activity.silent_s * 1000 : 0);
    const prompting = Boolean(activity?.prompting);
    if (prompting) {
      // An agent at work writes no event while it prints: its output and
      // jaiph's heartbeat tell. A heartbeat from before its last output is
      // out of date.
      const current = beats && !(printed !== null && activity.beat_at !== null && printed > activity.beat_at);
      from = Math.max(from, printed ?? -Infinity);
      quiet = Math.max(now - from, current ? activity.silent_s * 1000 : 0);
    }
    if (waited === now) quiet = 0;
    const ran = now - started - pausedWithin(pauses, started, now);
    // quiet_since: where the silence it reports begins, for the doctor.
    const run = { run_id: entry.run_id, def: entry.def, issue: entry.issue ?? "", stage: entry.stage ?? "", tail: activity?.tail ?? [], quiet_since: new Date(now - quiet).toISOString() };
    const name = `${entry.def} run ${short(entry.run_id)}`;
    if (quiet >= limit && prompting) {
      symptoms.push({ type: "stalled", ...run, text: `The agent of ${name} has printed nothing for ${minutes(quiet)} minutes.` });
    } else if (quiet >= limit) {
      const agent = beats ? `, and its agent has printed nothing for ${minutes(activity.silent_s * 1000)} minutes` : "";
      symptoms.push({ type: "stalled", ...run, text: `No new event from ${name} for ${minutes(quiet)} minutes${agent}.` });
    }
    const budget = factory.overBudget?.(entry, ran - span.ms);
    if (budget) over.push(budget);
    const stageLimit = STAGE_LIMIT_MINUTES[stageKey(entry.stage)];
    if (stageLimit && ran >= stageLimit * 60000) {
      symptoms.push({ type: "overtime", ...run, text: `The ${name} has run for ${minutes(ran)} minutes, past its stage's limit of ${stageLimit}.` });
    }
  }
  const active = new Set(factory.store.state.active.map((entry) => entry.run_id));
  for (const runId of state.journals.keys()) if (!active.has(runId)) state.journals.delete(runId);
  for (const runId of state.waits.keys()) if (!active.has(runId)) state.waits.delete(runId);
  forgetOutput(factory, active);
  return over;
}

// Work waits, nothing runs, and nothing the factory knows explains it: not
// paused, no tick error, no reason from idleReason, no worker restarting.
function idle(factory, state, seen, symptoms, now) {
  if (factory.paused || factory.lastError || factory.flowsChanged || factory.workers.restarting) return;
  const limit = (factory.policy.stall_minutes ?? DEFAULT_STALL_MINUTES) * 60000;
  const issues = factory.store.listIssues();
  const setUp = factory.setup().length === 0;
  const blocked = (issue) => issue.after && factory.store.getIssue(issue.after)?.state !== "done";
  const waiting = issues.filter((issue) => ["queued", "built"].includes(issue.state) || (issue.state === "ready" && setUp && !blocked(issue)));
  const ids = (list) => list.slice(0, 5).map((issue) => issue.id).join(", ");
  if (waiting.length && factory.store.state.active.length === 0 && !factory.idleReason() && held(state, seen, "queue_idle", now, limit)) {
    symptoms.push({ type: "queue_idle", issues: waiting.map((issue) => issue.id), text: `${ids(waiting)} ${waiting.length === 1 ? "waits" : "wait"}, and nothing has run for ${minutes(now - state.since.get("queue_idle"))} minutes with no reason the factory knows.` });
  }
  const approved = issues.filter((issue) => issue.state === "approved");
  const laneWaits = approved.length > 0 && setUp && !factory.laneBusy() && !(factory.repo.needsSync() && factory.syncProblem());
  if (laneWaits && held(state, seen, "lane_idle", now, limit)) {
    symptoms.push({ type: "lane_idle", issues: approved.map((issue) => issue.id), text: `${ids(approved)} ${approved.length === 1 ? "is" : "are"} approved, and Integrate has not started for ${minutes(now - state.since.get("lane_idle"))} minutes.` });
  }
}

const symptomId = (symptom) => `${symptom.type}:${symptom.run_id ?? symptom.worker ?? ""}`;

// Says each new symptom once, in its one sentence, in Activity and on its
// issue: a run's once while the run is in flight, another once while it holds.
function announce(factory, state, symptoms) {
  const active = new Set(factory.store.state.active.map((entry) => entry.run_id));
  const ids = new Set(symptoms.map(symptomId));
  for (const [id, runId] of state.told) if (runId ? !active.has(runId) : !ids.has(id)) state.told.delete(id);
  for (const symptom of symptoms) {
    const id = symptomId(symptom);
    if (state.told.has(id)) continue;
    state.told.set(id, symptom.run_id ?? "");
    // A repeating tick error already has its banner and its one issue.
    if (symptom.type === "tick_error") factory.log(`watchdog: ${symptom.text}`);
    else tell(factory, symptom.issue ? factory.store.getIssue(symptom.issue) : null, symptom.text);
  }
}

// A pause since the last tick: said once, and the timers the watchdog
// holds move on by it.
function wake(factory, state, now, mono) {
  const graceMs = (factory.policy.pause_grace_minutes ?? 5) * 60000;
  const pause = notePause(state, now, mono, { tickMs: factory.config?.tickMs, graceMs });
  if (!pause) return;
  for (const [id, since] of state.since) state.since.set(id, since + pause.ms);
  const resume = graceMs ? `in ${minutes(graceMs)} minutes` : "now";
  tell(factory, null, `The machine was asleep or paused for ${minutes(pause.ms)} minutes, so the watchdog leaves that time out of its stall checks and resumes them ${resume}.`);
}

// The watchdog's pass, at the end of every tick (also paused, or after the
// tick failed). `now` is wall time and `mono` a monotonic reading, both in
// milliseconds; without `mono` (a pass outside the tick) no pause is measured.
export async function watch(factory, now = Date.now(), mono = null) {
  const state = stateOf(factory);
  if (mono !== null) wake(factory, state, now, mono);
  const seen = new Set();
  const symptoms = [];
  orphans(factory, state, seen, now);
  staleRuns(factory);
  await revive(factory, state, symptoms, now);
  const over = runs(factory, state, symptoms, now);
  if (over.length) await factory.stopOverBudget(over);
  if (!inGrace(state.pauses, now)) idle(factory, state, seen, symptoms, now);
  if (factory.errorRun && now - factory.errorRun.since >= REPEAT_MS) {
    symptoms.push({ type: "tick_error", text: `The same tick error has repeated for ${minutes(now - factory.errorRun.since)} minutes: ${factory.lastError}` });
  }
  for (const id of state.since.keys()) if (!seen.has(id)) state.since.delete(id);
  const at = new Date(now).toISOString();
  const before = new Map(state.symptoms.map((symptom) => [symptomId(symptom), symptom.since]));
  state.symptoms = symptoms.map((symptom) => ({ ...symptom, since: before.get(symptomId(symptom)) ?? at }));
  announce(factory, state, state.symptoms);
}

// What the watchdog sees now, for the doctor and /api/status: each symptom
// with its type, its run or issue, a sentence, and since when it holds.
export function symptoms(factory) {
  return stateOf(factory).symptoms;
}

// The last pause the watchdog measured since the start, for /api/status:
// { start, minutes, grace_end }, or null.
export function lastPause(factory) {
  return describePause(stateOf(factory).pauses);
}
