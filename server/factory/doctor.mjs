// The doctor: an agent run in the sandbox for a run of an issue the watchdog
// flagged as stalled or overtime (flows/support/doctor.jh). After each watchdog
// pass, consultDoctor hands it each such run once. Inside the sandbox it
// kills a hung process of that run or cleans its scratch clone; the control
// plane does the rest when it settles (settleDoctor):
//
//   killed, cleaned   the run is cancelled and its stage starts again
//   cancel_run        the run is cancelled and the issue waits in attention
//   open_issue        the same, and one issue is filed with the diagnosis
//   restart_worker    the run is cancelled and its stage starts again;
//                     new work goes to a fresh agent container and the
//                     worker's other runs finish where they are; a worker
//                     that does not answer restarts, its runs back in line
//   none              the run is left alone
//
// Nothing that kills is done to a run that is printing (liveness.mjs): one
// that printed in the two minutes before the doctor would be called is
// left running, "the agent is producing output", and no fix is counted;
// one that printed while the doctor worked is not cancelled.
//
// A doctor call counts as one of the issue's fixes (intervene in
// watchdog.mjs): past two, the issue goes to attention with the doctor's
// last finding instead, and its run is cancelled. Each outcome is one
// sentence in Activity and on the issue, by "doctor". The doctor is an
// agent run: it needs the def, the budget and a free agent slot; when the
// worker is full, the next pass tries again.

import { clip } from "../core/text.mjs";
import { WorkerBusy } from "../workers/index.mjs";
import { markCancelled } from "./cancel.mjs";
import { OUTPUT_WINDOW_MS, printedSince } from "./liveness.mjs";
import { inGrace, pausedWithin } from "./pause.mjs";
import { inheritMarks } from "./intake.mjs";
import { STAGES, stageKey, stageLabel } from "./stages.mjs";
import { MAX_INTERVENTIONS, intervene } from "./watchdog.mjs";

export const DOCTOR_DEF = "doctor";
export const DOCTOR_ACTIONS = ["killed", "cleaned", "cancel_run", "restart_worker", "open_issue", "none"];
const SYMPTOMS = ["stalled", "overtime"];
const PRINTING = "the agent is producing output";
// A doctor run is stopped after this long: the run it treats waits for it.
export const DOCTOR_LIMIT_MS = 10 * 60000;

const short = (runId) => String(runId).slice(0, 8);
const runName = (entry) => `${entry.def} run ${short(entry.run_id)}`;
// An agent's sentence as the end of ours: one line, no final stop, and a
// lower-case first word unless it is a name or an acronym.
function clause(text) {
  const line = String(text ?? "").replace(/\s+/g, " ").trim().replace(/[.!]+$/, "").slice(0, 300);
  return /^[A-Z][a-z]/.test(line) ? line[0].toLowerCase() + line.slice(1) : line || "it gave no diagnosis";
}

// One sentence by the doctor, in Activity and on the issue.
async function say(factory, issue, text) {
  await factory.store.logDispatch({ at: new Date().toISOString(), kind: "watchdog", issue: issue.id, by: "doctor", note: text });
  await factory.store.say(issue, "doctor", "comment", text);
  factory.log(`doctor: ${issue.id}: ${text}`);
}

const reasonFor = {
  watchdog: "the run is past a limit the watchdog sets or its fixes are used up",
  doctor: "Dr. Watson's finding",
};

export async function stopRun(factory, entry, by) {
  await markCancelled(factory, entry, { caller: by, reason: reasonFor[by] ?? "Dr. Watson's finding" });
  await factory.workers.byRun(entry).cancel(entry.run_id).catch((error) => factory.log(`doctor: could not cancel ${runName(entry)}: ${error.message}`));
}

// Whether the silence a symptom reports overlaps a pause of the machine,
// or the grace period after one. The watchdog never reports such a silence;
// this checks it again before an agent is spent on a sleep.
export function overlapsPause(pauses, symptom, now) {
  const from = Date.parse(symptom.quiet_since ?? "");
  return inGrace(pauses, now) || !Number.isFinite(from) || pausedWithin(pauses, from, now) > 0;
}

// Before the doctor is called, or a run whose fixes are used up is
// cancelled: whether it printed since `since`. Then the doctor answers
// none, said once per run, and nothing is done. A run that is quiet only
// in its journal is busy, not hung.
async function producingOutput(factory, issue, entry, since, now) {
  if (!printedSince(factory, entry.run_id, since, now)) return false;
  factory.doctorSpared ??= new Set();
  if (!factory.doctorSpared.has(entry.run_id)) {
    factory.doctorSpared.add(entry.run_id);
    await say(factory, issue, `Dr. Watson looked at ${runName(entry)} and left it running: ${PRINTING}.`);
  }
  return true;
}

// The doctor's newest sentence on an issue, or "".
export function doctorFinding(_factory, issue) {
  const said = [
    ...(issue.history ?? []).filter((entry) => entry.by === "doctor").map((entry) => ({ at: entry.at, text: entry.note })),
    ...(issue.thread ?? []).filter((entry) => entry.by === "doctor"),
  ];
  return said.sort((a, b) => String(a.at ?? "").localeCompare(String(b.at ?? ""))).at(-1)?.text ?? "";
}

// After the watchdog's pass: each stalled or overtime agent run of an
// issue goes to the doctor once, unless the issue's fixes are used up.
// `windowMs`: how far back output spares a run.
export async function consultDoctor(factory, now = Date.now(), windowMs = OUTPUT_WINDOW_MS) {
  const active = factory.store.state.active;
  const pauses = factory.watchdogState?.pauses ?? [];
  for (const entry of active.filter((item) => item.doctor_for && !item.cancelled_by)) {
    const started = Date.parse(entry.started_at);
    if (now - started - pausedWithin(pauses, started, now) >= DOCTOR_LIMIT_MS) await stopRun(factory, entry, "watchdog");
  }
  if (factory.paused) return;
  for (const runId of factory.doctorSpared ?? []) if (!active.some((item) => item.run_id === runId)) factory.doctorSpared.delete(runId);
  for (const symptom of factory.symptoms()) {
    const entry = SYMPTOMS.includes(symptom.type) ? active.find((item) => item.run_id === symptom.run_id) : null;
    const issue = entry?.issue && entry.role === "agent" ? factory.store.getIssue(entry.issue) : null;
    if (!issue || entry.doctor_run || entry.cancelled_by || issue.state !== STAGES[stageKey(entry.stage)]?.during) continue;
    if (overlapsPause(pauses, symptom, now) || !factory.needsDef(DOCTOR_DEF)) continue;
    if (await producingOutput(factory, issue, entry, now - windowMs, now)) continue;
    const why = symptom.text.replace(/\.$/, "");
    if ((issue.interventions ?? 0) >= MAX_INTERVENTIONS) {
      const finding = factory.doctorFinding(issue);
      await intervene(factory, issue, entry.stage, why, finding ? `Dr. Watson's last finding: ${finding}` : "");
      await stopRun(factory, entry, "watchdog");
      continue;
    }
    // The doctor runs on the container that runs the run, so it sees the
    // run's processes: a replaced one, when the run started there.
    const home = factory.workers.byRun(entry);
    const on = home?.running && home !== factory.workers.for(DOCTOR_DEF) ? home : null;
    if (factory.budget().exhausted || (!on && !factory.workers.up("agent"))) return;
    let run;
    try {
      const args = { symptom: symptom.text, run_id: entry.run_id, run_def: entry.def, issue: issue.id, tail: (symptom.tail ?? []).join("\n") };
      run = await factory.dispatch(DOCTOR_DEF, args, { doctor_for: entry.run_id, by: "watchdog" }, on);
    } catch (error) {
      if (!(error instanceof WorkerBusy)) factory.log(`doctor: could not start for ${runName(entry)}: ${error.message}`);
      return;
    }
    if (!home?.running) await say(factory, issue, `Dr. Watson found no running container for ${runName(entry)}, so it works on the newest agent container, where that run's processes may not show.`);
    await intervene(factory, issue, entry.stage, why);
    await factory.store.saveIssue(issue);
    entry.doctor_run = run.run_id;
    // What the run had printed when the doctor was called: the baseline a
    // kill is measured against, so the kill's own output never counts.
    entry.doctor_output = outputOf(factory, entry.run_id);
    await factory.store.saveState();
  }
}

// What run `runId` has printed so far, { bytes, at }, or null.
function outputOf(factory, runId) {
  const key = factory.runs.keyForRunId?.(runId);
  return (key && factory.runs.output?.(key)) || null;
}

// One issue for a bug the doctor found in the factory or its workflows,
// while none for the same def is open; a later one adds a note to it. Either
// carries the treated issue's untrusted and audit marks.
async function fileIssue(factory, issue, target, finding) {
  const fingerprint = `doctor:${target.def}`;
  const known = factory.store.listIssues().find((other) => other.fingerprint === fingerprint && !["done", "rejected", "split"].includes(other.state));
  const text = `${finding.diagnosis}\n\n${finding.details}\n\n_Found by Dr. Watson in ${runName(target)} of ${issue.id}._`;
  if (known) {
    // The text may carry what an untrusted author steered into the diagnosis.
    await factory.store.update(known, (draft, op) => {
      inheritMarks(draft, issue);
      op.say("doctor", "comment", text);
    });
    return known;
  }
  const fields = { title: `Dr. Watson: ${clip(finding.diagnosis, 100)}`, body: text, source: "doctor", fingerprint, by: "factory" };
  inheritMarks(fields, issue);
  return factory.store.createIssue(fields);
}

// A doctor run finished. Its finding is kept on the run it treated, which
// settles after it (settle.mjs waits for the doctor) and then goes on as
// afterDoctor says.
export async function settleDoctor(factory, entry, run, status, text) {
  const target = factory.store.state.active.find((item) => item.run_id === entry.doctor_for);
  const issue = target?.issue ? factory.store.getIssue(target.issue) : null;
  // Gone, moved on, or cancelled by you meanwhile: your cancel stands.
  if (!issue || issue.state !== STAGES[stageKey(target.stage)]?.during || target.cancelled_by) return;
  let result;
  try {
    if (status !== "succeeded") throw new Error(String(text || `the run ${status}`).split("\n")[0]);
    result = factory.parseResult(run);
  } catch (error) {
    await say(factory, issue, `Dr. Watson could not diagnose ${runName(target)}: ${clause(error.message.split("\n")[0])}.`);
    return;
  }
  const action = DOCTOR_ACTIONS.includes(result.action) ? result.action : "none";
  const finding = { action, diagnosis: String(result.diagnosis ?? "").trim() || "No diagnosis.", details: clip(String(result.details ?? "").trim(), 1500) };
  // A run that printed while the doctor worked is not cancelled. After a
  // kill or a cleanup it prints anyway, so those are judged by the capture
  // the treat step read just before acting (result.output_checked) against
  // the size when the doctor was called; without either, they stand.
  const since = Date.parse(entry.started_at) || Date.now() - OUTPUT_WINDOW_MS;
  const checked = result.output_checked?.bytes;
  const base = target.doctor_output?.bytes;
  const grew = ["killed", "cleaned"].includes(action)
    ? Number.isFinite(checked) && Number.isFinite(base) && checked > base
    : ["cancel_run", "open_issue"].includes(action) && printedSince(factory, target.run_id, since, Date.now());
  if (grew) {
    await say(factory, issue, `Dr. Watson looked at ${runName(target)} and left it running: ${PRINTING}.`);
    return;
  }
  target.doctor = finding;
  await factory.store.saveState();
  if (action === "open_issue") target.doctor.filed = (await fileIssue(factory, issue, target, finding)).id;
  if (["killed", "cleaned", "cancel_run", "open_issue"].includes(action)) {
    await stopRun(factory, target, "doctor");
    return;
  }
  if (action === "restart_worker") {
    await restartWorker(factory, issue, target, finding);
    return;
  }
  await say(factory, issue, `Dr. Watson looked at ${runName(target)} and left it running: ${clause(finding.diagnosis)}.`);
}

// restart_worker. A worker that still answers keeps its other runs: the
// hung run is cancelled, and its stage starts again once it settles
// (afterDoctor). An agent container that takes new runs is replaced by a
// fresh one for new work; the other runs finish on the old one, which
// stops when the last of them settles (retire in server/workers). A
// replaced container already takes no new work, and a local worker cannot
// be replaced, so there only the run is cancelled. A worker that does not
// answer at all restarts, and its runs go back in line as interrupted.
async function restartWorker(factory, issue, target, finding) {
  const { workers } = factory;
  const worker = workers.byRun(target);
  if (!worker.running || !(await worker.health())) {
    await say(factory, issue, `Dr. Watson restarted the ${worker.label} for ${runName(target)}, so its runs go back in line: ${clause(finding.diagnosis)}.`);
    await worker.restart().catch((error) => factory.log(`doctor: the ${worker.label} did not restart: ${error.message}`));
    return;
  }
  finding.worker = "kept";
  if (worker === workers.agent && worker.connector?.facts.freshOnChange) {
    const running = factory.store.state.active.filter((entry) => entry.role !== "host" && workers.byRun(entry) === worker).map((entry) => entry.run_id);
    try {
      await stopRun(factory, target, "doctor");
      await factory.freshAgent(running);
      finding.worker = "fresh";
      factory.log(`doctor: a fresh agent container takes new work; ${running.length} run(s) finish on the old one`);
    } catch (error) {
      finding.worker = "failed";
      factory.log(`doctor: no fresh agent container could start, so the old one goes on serving: ${error.message}`);
    }
  } else {
    await stopRun(factory, target, "doctor");
  }
  await factory.store.saveState();
}

// What afterDoctor says the doctor did for restart_worker.
const RESTARTED = {
  fresh: (name) => `cancelled ${name} and moved new work to a fresh agent container`,
  failed: (name) => `cancelled ${name} and kept the agent container, since no fresh one could start`,
  kept: (name) => `cancelled ${name} and left the worker's other runs going`,
};

// A run the doctor had cancelled, settled: killed and cleaned start its
// stage again, as does restart_worker; cancel_run and open_issue leave the
// issue to a human.
export async function afterDoctor(factory, issue, entry) {
  const { action, diagnosis, details, filed } = entry.doctor ?? { action: "cancel_run", diagnosis: "", details: "" };
  const { from } = STAGES[stageKey(entry.stage)];
  const name = runName(entry);
  if (["killed", "cleaned", "restart_worker"].includes(action)) {
    const did = action === "killed" ? `killed a hung process of ${name}`
      : action === "cleaned" ? `cleaned the scratch clone of ${name}` : RESTARTED[entry.doctor.worker ?? "kept"](name);
    await factory.store.transition(issue, from, "doctor", `Dr. Watson ${did}, so the ${stageLabel(entry.stage)} starts again (fix ${issue.interventions ?? 1} of ${MAX_INTERVENTIONS}): ${clause(diagnosis)}.`);
    return;
  }
  const also = filed ? ` and filed ${filed}` : "";
  issue.error = clip(`Dr. Watson cancelled ${name}${also}: ${diagnosis}\n\n${details}`, 6000);
  issue.failed_from = from;
  await factory.store.transition(issue, "attention", "doctor", `Dr. Watson cancelled ${name}${also}, so it waits for you: ${clause(diagnosis)}.`);
}

// Once, at the start (I-0248): the doctor spent a fix of I-0245 on a build
// that was printing. Its count goes back to 0, with a note in its history.
// The title is matched too, so another ledger's I-0245 is left alone.
const WRONG_FIX = {
  id: "I-0245",
  title: "Health-check the factory after a restart",
  note: "Dr. Watson's fix on this issue was spent on a build that was printing, not hung, so its count of fixes went back to 0.",
};

export async function restoreWrongFix(factory) {
  const issue = factory.store.getIssue(WRONG_FIX.id);
  if (!String(issue?.title ?? "").startsWith(WRONG_FIX.title) || !issue.interventions) return false;
  if (issue.history.some((row) => row.note === WRONG_FIX.note)) return false;
  await factory.store.update(issue, (draft, op) => {
    draft.interventions = 0;
    op.transition(draft.state, "factory", WRONG_FIX.note);
  });
  return true;
}
