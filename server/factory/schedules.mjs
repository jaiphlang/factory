// Schedules: what the factory starts on a cron clock. Each runs one action:
// `def`, a def of the served workflows with its `args`, or `command`, a
// shell string run by the run_command def on the agent worker, where agents
// run. Adding, changing and removing one is a commit to factory.json
// (writeSettings in settings.mjs); this file holds the checks that need the
// served workflows, the suggested schedules, starting a schedule, and
// recording how it went. An import schedule's results are filed in
// imports.mjs. A Ship schedule queues the ship as the Ship button does
// (ship.mjs).

import { ActionError, HttpError } from "../core/errors.mjs";
import { checkImportArgs, isImportDef } from "./imports.mjs";
import { SHIP_DEF } from "./ship.mjs";

// The def that runs a command schedule. contract.json lists it as optional:
// workflows from before command schedules keep loading without it.
export const COMMAND_DEF = "run_command";

const FIELDS = ["id", "title", "cron", "def", "args", "command", "enabled"];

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

// A host def writes to the clone or holds a tracker token, so a schedule
// cannot run one. The exceptions: an import def only holds the token, and
// ship is what the Ship button runs, queued the same way. Sync and undo run
// where agents run, but their result moves the clone: never on a schedule.
const REWRITES = ["sync", "undo"];
const schedulable = (factory, def) => def !== COMMAND_DEF && !REWRITES.includes(def) && (factory.workers.roleOf(def) !== "host" || isImportDef(def) || def === SHIP_DEF);
// The parameters a schedule sets. Ship's come from the factory: your
// checkout and its branch.
const paramsOf = (factory, def) => (def === SHIP_DEF ? [] : factory.defParams[def]);

// What a schedule from the API may call, against the served workflows.
export function checkAction(factory, schedule) {
  if (schedule.command !== undefined) {
    if (!has(factory, COMMAND_DEF)) throw new ActionError(`command schedules need the ${COMMAND_DEF} def, which this factory.jh does not export; load the shipped factory.jh on the Flows page`);
    return;
  }
  const { def, args } = schedule;
  if (!has(factory, def)) throw new ActionError(`unknown flow "${def}": factory.jh does not export it`);
  if (def === COMMAND_DEF) throw new ActionError(`set command instead of naming ${COMMAND_DEF}`);
  if (!schedulable(factory, def)) throw new ActionError(`"${def}" writes to the clone or holds a tracker token; a schedule cannot run it`);
  const unknown = Object.keys(args ?? {}).filter((key) => !paramsOf(factory, def).includes(key));
  if (unknown.length) throw new ActionError(`"${def}" takes no ${unknown.join(", ")}; it takes ${paramsOf(factory, def).join(", ") || "nothing"}`);
  checkImportArgs(def, args);
}

// Schedules the page offers to add. Each pre-fills the add form, disabled,
// so nothing is created or runs without a save and a switch. One is left
// out when factory.jh does not export its def, when a schedule already runs
// that def, or (the GitHub import) when the checkout has no GitHub origin.
function suggestions(factory) {
  const project = factory.repo.githubProject();
  return [
    project ? {
      id: "github-issues", title: "Check GitHub issues every 15 minutes", cron: "*/15 * * * *",
      def: "import_github_issues", args: { project, label: "factory", trusted_authors: "", write_back: "no" },
    } : null,
    {
      id: "docs-audit", title: "Docs audit every weekday", cron: "30 3 * * 1-5",
      def: "docs_parity", args: { docs_paths: factory.config.docs_paths },
    },
    {
      id: "improvement-audit", title: "Improvement audit every week", cron: "0 4 * * 1",
      def: "improvement_audit", args: { budget: "8", window: "7" },
    },
    { id: "ship", title: "Ship every hour", cron: "0 * * * *", def: SHIP_DEF, args: {} },
  ].filter((entry) => entry && has(factory, entry.def) && !factory.config.schedules.some((schedule) => schedule.def === entry.def))
    .map((entry) => ({ ...entry, enabled: false }));
}

// The flows a schedule may name, with their parameters, whether commands
// are available, and the suggestions: what the Schedules page offers.
export function scheduleChoices(factory) {
  const flows = Object.entries(factory.defParams)
    .filter(([def]) => schedulable(factory, def))
    .map(([name]) => ({ name, params: paramsOf(factory, name) }));
  return { flows, commands: has(factory, COMMAND_DEF), suggestions: suggestions(factory) };
}

// Sets the action fields a request names. "" or null clears one; naming
// only one of def and command drops the other, so an edit can switch.
function setAction(entry, { def, args, command }) {
  for (const [key, value] of [["def", def], ["command", command], ["args", args]]) {
    if (value === undefined) continue;
    if (value === null || value === "") delete entry[key];
    else entry[key] = value;
  }
  if (command && def === undefined) {
    delete entry.def;
    if (args === undefined) delete entry.args;
  }
  if (def && command === undefined) delete entry.command;
}

const checkSaved = (factory, id) => (config) => checkAction(factory, config.schedules.find((schedule) => schedule.id === id));

export function createSchedule(factory, body) {
  const { id, title, cron, enabled, ...action } = fieldsOf(body);
  const entry = { id, ...(title === undefined ? {} : { title }), cron };
  setAction(entry, action);
  if (enabled !== undefined) entry.enabled = Boolean(enabled);
  return factory.writeSettings((raw) => {
    raw.schedules ??= [];
    if (!Array.isArray(raw.schedules)) throw new ActionError("schedules in factory.json is not a list");
    if (raw.schedules.some((schedule) => schedule.id === id)) throw new ActionError(`a schedule "${id}" already exists`);
    raw.schedules.push(entry);
  }, `Add the ${id} schedule`, checkSaved(factory, id));
}

export async function updateSchedule(factory, id, body) {
  existing(factory, id);
  const { id: newId = id, title, cron, enabled, ...action } = fieldsOf(body);
  const rename = newId !== id;
  if (rename) notRunning(factory, id, "rename");
  const run = await factory.writeSettings((raw) => {
    const entry = (raw.schedules ?? []).find((schedule) => schedule.id === id);
    if (!entry) throw new ActionError(`schedule ${id} is not in factory.json`);
    if (rename && raw.schedules.some((schedule) => schedule.id === newId)) throw new ActionError(`a schedule "${newId}" already exists`);
    entry.id = newId;
    if (title !== undefined) entry.title = title;
    if (cron !== undefined) entry.cron = String(cron);
    if (enabled !== undefined) entry.enabled = Boolean(enabled);
    setAction(entry, action);
  }, rename ? `Rename the ${id} schedule to ${newId}` : `Change the ${id} schedule`, checkSaved(factory, newId));
  // The last run moves with the schedule.
  const saved = factory.store.state.schedules[id];
  if (rename && saved?.last) {
    factory.store.state.schedules[newId] = { last: saved.last };
    factory.store.saveState();
  }
  return run;
}

export function deleteSchedule(factory, id) {
  existing(factory, id);
  notRunning(factory, id, "delete");
  return factory.writeSettings((raw) => {
    const kept = (raw.schedules ?? []).filter((schedule) => schedule.id !== id);
    if (kept.length === (raw.schedules ?? []).length) throw new ActionError(`schedule ${id} is not in factory.json`);
    raw.schedules = kept;
  }, `Remove the ${id} schedule`);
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
  if (schedule.command === undefined) return factory.dispatch(schedule.def, withEveryParam(factory, schedule), { schedule: schedule.id, by });
  if (!has(factory, COMMAND_DEF)) throw new ActionError(`${schedule.id} is a command schedule, and this factory.jh does not export ${COMMAND_DEF}`);
  return factory.dispatch(COMMAND_DEF, { command: schedule.command }, { schedule: schedule.id, by });
}

// Queues the ship, as the Ship button does; it returns no run, which starts
// in the lane. On its clock it ships only when there is something to ship.
function shipBySchedule(factory, schedule, by) {
  if (by === "cron" && factory.repo.ahead() === 0 && !factory.repo.needsSync()) {
    factory.log(`schedule ${schedule.id}: nothing new to ship`);
    return null;
  }
  factory.queueShip({ by, schedule: schedule.id });
  return null;
}

// A scheduled run that is not an audit (audits.mjs): its status and the
// end of its output.
export function settleScheduled(factory, entry, status, text) {
  const saved = (factory.store.state.schedules[entry.schedule] ??= {});
  const output = String(text ?? "").trimEnd();
  saved.last = { at: new Date().toISOString(), run_id: entry.run_id, status, summary: output.length > 1500 ? `…${output.slice(-1500)}` : output };
  factory.store.saveState();
  factory.log(`schedule ${entry.schedule} ${status}`);
}
