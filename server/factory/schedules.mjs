// Schedules: what the factory starts on a cron clock. Each runs one
// exported def of the served workflows with its `args`, on the worker it
// names ("worker": "host", or the agent worker by default). The factory
// knows no schedule def by name: an import, a write-back
// or an audit is the workflows' own flow, and one that files issues does
// it through the HTTP API (docs/schedules.md). A def that takes `readings`
// calls an agent: it waits for capacity and counts against the daily
// budget. Adding, changing and removing a schedule is a commit to
// factory.json (writeSettings in settings.mjs); this file holds the checks
// that need the served workflows, the suggested schedule, starting a
// schedule, and recording how it went. A Ship schedule queues the ship as
// the Ship button does (ship.mjs).

import { ActionError, HttpError } from "../core/errors.mjs";
import { handOffAuditDigest } from "./improvement-digest.mjs";
import { SHIP_DEF } from "./ship.mjs";

const AUDIT_DEF = "improvement_audit";

const FIELDS = ["id", "title", "cron", "timezone", "def", "args", "worker", "env", "enabled"];

function fieldsOf(body) {
  const unknown = Object.keys(body).filter((key) => !FIELDS.includes(key));
  if (unknown.length) throw new ActionError(`unknown schedule field: ${unknown.join(", ")}`);
  return body;
}

function existing(factory, id) {
  if (!factory.config.schedules.some((schedule) => schedule.id === id)) throw new HttpError(404, `unknown schedule: ${id}`);
}

function notRunning(factory, id, what) {
  if (factory.store.state.active.some((entry) => entry.schedule === id)) throw new ActionError(`${id} is running; ${what} it when the run ends`);
}

const has = (factory, def) => Object.hasOwn(factory.defParams, def);

// A host def writes to the clone, so a schedule cannot run one; ship is
// the exception: what the Ship button runs, queued the same way. Sync and
// undo run where agents run, but their result moves the clone: never on a
// schedule.
const REWRITES = ["sync", "undo"];
const schedulable = (factory, def) => !REWRITES.includes(def) && (def === SHIP_DEF || factory.workers.roleOf(def) !== "host");
// The parameters a schedule sets. Ship's come from the factory: your
// checkout and its branch.
const paramsOf = (factory, def) => (def === SHIP_DEF ? [] : factory.defParams[def]);

// Whether a run of `def` calls an agent: the def takes the capacity
// readings. One that does waits for capacity and counts against the daily
// budget; one that does not (a script) starts at once and is free.
export const callsAgent = (factory, def) => Boolean(factory.defParams?.[def]?.includes("readings"));

// The worker a schedule's runs go to: "host" or "agent".
export const scheduleRole = (factory, schedule) => (schedule.worker === "host" ? "host" : factory.workers.roleOf(schedule.def));

// What a schedule from the API may call, against the served workflows.
export function checkAction(factory, schedule) {
  const { def, args } = schedule;
  if (!has(factory, def)) throw new ActionError(`unknown flow "${def}": factory.jh does not export it`);
  if (!schedulable(factory, def)) throw new ActionError(`"${def}" writes to the clone; a schedule cannot run it`);
  if (def === SHIP_DEF && schedule.worker !== undefined) throw new ActionError("a Ship schedule runs where the Ship button does; it takes no worker");
  const unknown = Object.keys(args ?? {}).filter((key) => !paramsOf(factory, def).includes(key));
  if (unknown.length) throw new ActionError(`"${def}" takes no ${unknown.join(", ")}; it takes ${paramsOf(factory, def).join(", ") || "nothing"}`);
}

// The schedule the page offers to add: Ship, which every factory.jh
// exports. It pre-fills the add form, disabled, so nothing is created or
// runs without a save and a switch, and it is left out once a schedule
// runs ship. Integrations and audits are the workflows' own: their
// schedules are in docs/schedules.md.
function suggestions(factory) {
  return [{ id: "ship", title: "Ship every hour", cron: "0 * * * *", def: SHIP_DEF, args: {} }]
    .filter((entry) => has(factory, entry.def) && !factory.config.schedules.some((schedule) => schedule.def === entry.def))
    .map((entry) => ({ ...entry, enabled: false }));
}

// The flows a schedule may name, with their parameters and whether each
// calls an agent, and the suggestions: what the Schedules page offers.
export function scheduleChoices(factory) {
  const flows = Object.entries(factory.defParams)
    .filter(([def]) => schedulable(factory, def))
    .map(([name]) => ({ name, params: paramsOf(factory, name), agent: callsAgent(factory, name) }));
  return { flows, suggestions: suggestions(factory) };
}

// Sets the time zone a request names; "" or null clears it (server local time).
function setZone(entry, timezone) {
  if (timezone === null || timezone === "") delete entry.timezone;
  else if (timezone !== undefined) entry.timezone = String(timezone);
}

// Sets the action fields a request names; "" or null clears worker, null or [] clears env.
function setAction(entry, { def, args, worker, env }) {
  if (def !== undefined) entry.def = def;
  if (args !== undefined) entry.args = args;
  if (worker === null || worker === "" || worker === "agent") delete entry.worker;
  else if (worker !== undefined) entry.worker = worker;
  if (env === null || (Array.isArray(env) && !env.length)) delete entry.env;
  else if (env !== undefined) entry.env = env;
}

const checkSaved = (factory, id) => (config) => checkAction(factory, config.schedules.find((schedule) => schedule.id === id));

export async function createSchedule(factory, body, by = "human") {
  const { id, title, cron, timezone, enabled, ...action } = fieldsOf(body);
  const entry = { id, ...(title === undefined ? {} : { title }), cron };
  setZone(entry, timezone);
  setAction(entry, action);
  if (enabled !== undefined) entry.enabled = Boolean(enabled);
  return factory.writeSettings((raw) => {
    raw.schedules ??= [];
    if (!Array.isArray(raw.schedules)) throw new ActionError("schedules in factory.json is not a list");
    if (raw.schedules.some((schedule) => schedule.id === id)) throw new ActionError(`a schedule "${id}" already exists`);
    raw.schedules.push(entry);
  }, `Add the ${id} schedule`, checkSaved(factory, id), by);
}

export async function updateSchedule(factory, id, body, by = "human") {
  existing(factory, id);
  const { id: newId = id, title, cron, timezone, enabled, ...action } = fieldsOf(body);
  const rename = newId !== id;
  if (rename) notRunning(factory, id, "rename");
  const run = await factory.writeSettings((raw) => {
    const entry = (raw.schedules ?? []).find((schedule) => schedule.id === id);
    if (!entry) throw new ActionError(`schedule ${id} is not in factory.json`);
    if (rename && raw.schedules.some((schedule) => schedule.id === newId)) throw new ActionError(`a schedule "${newId}" already exists`);
    entry.id = newId;
    if (title !== undefined) entry.title = title;
    if (cron !== undefined) entry.cron = String(cron);
    setZone(entry, timezone);
    if (enabled !== undefined) entry.enabled = Boolean(enabled);
    setAction(entry, action);
  }, rename ? `Rename the ${id} schedule to ${newId}` : `Change the ${id} schedule`, checkSaved(factory, newId), by);
  // The last run moves with the schedule.
  const saved = factory.store.state.schedules[id];
  if (rename && saved?.last) {
    factory.store.state.schedules[newId] = { last: saved.last };
    await factory.store.saveState();
  }
  return run;
}

export async function deleteSchedule(factory, id, by = "human") {
  existing(factory, id);
  notRunning(factory, id, "delete");
  return factory.writeSettings((raw) => {
    const kept = (raw.schedules ?? []).filter((schedule) => schedule.id !== id);
    if (kept.length === (raw.schedules ?? []).length) throw new ActionError(`schedule ${id} is not in factory.json`);
    raw.schedules = kept;
  }, `Remove the ${id} schedule`, undefined, by);
}

// The schedule's args with "" for each parameter it leaves out: the worker
// refuses a call that misses one, and the form does not send empty fields.
// `readings` is left to dispatch.
function withEveryParam(factory, { def, args }) {
  const missing = (factory.defParams[def] ?? []).filter((param) => param !== "readings" && !(param in args));
  return { ...args, ...Object.fromEntries(missing.map((param) => [param, ""])) };
}

export async function runSchedule(factory, schedule, by) {
  if (factory.store.state.active.some((entry) => entry.schedule === schedule.id)) {
    throw new ActionError(`${schedule.id} is already running`);
  }
  if (schedule.def === SHIP_DEF) return shipBySchedule(factory, schedule, by);
  const host = schedule.worker === "host";
  // A schedule that lists env runs on its own worker, which alone holds those values.
  const on = !host ? null : schedule.env?.length ? await factory.workers.forSchedule(schedule) : factory.workers.host;
  const args = withEveryParam(factory, schedule);
  // The audit's digest is built here, from the store, and handed off: no
  // runs, archive or ledger is mounted into a local agent container, and a
  // ledger kept in a database has no files for the host's script to read.
  if (schedule.def === AUDIT_DEF) await handOffAuditDigest(factory.config, factory.store, args.window ?? "");
  return factory.dispatch(schedule.def, args, { schedule: schedule.id, by }, on, host ? "host" : null);
}

// Queues the ship, as the Ship button does; it returns no run, which starts
// in the lane. On its clock it ships only when there is something to ship.
async function shipBySchedule(factory, schedule, by) {
  if (by === "cron" && factory.repo.ahead() === 0 && !factory.repo.needsSync()) {
    factory.log(`schedule ${schedule.id}: nothing new to ship`);
    return null;
  }
  await factory.queueShip({ by, schedule: schedule.id });
  return null;
}

// A scheduled run's last outcome: its status and a summary. The summary is
// the result's `summary` when it returns one, else the end of its output.
// A result with `findings` files each one for triage as an audit finding,
// source "audit:<result.source, else the def>" (audits.mjs): the
// convention the shipped audits use, so their agent output never holds
// the factory's API token.
export async function settleScheduled(factory, entry, status, text, run = null) {
  const saved = (factory.store.state.schedules[entry.schedule] ??= {});
  const output = String(text ?? "").trimEnd();
  const last = { at: new Date().toISOString(), run_id: entry.run_id, status, summary: output.length > 1500 ? `…${output.slice(-1500)}` : output };
  let result = null;
  if (status === "succeeded" && run) {
    try {
      result = factory.parseResult(run);
    } catch {
      result = null;
    }
  }
  if (result && typeof result === "object" && !Array.isArray(result)) {
    if (typeof result.summary === "string") last.summary = result.summary.slice(0, 1500);
    if (Array.isArray(result.findings)) Object.assign(last, await factory.fileFindings(entry, result, run.run_id));
  }
  saved.last = last;
  await factory.store.saveState();
  factory.log(`schedule ${entry.schedule} ${status}${last.findings === undefined ? "" : `: ${last.findings} finding(s), ${last.filed} new`}`);
}
