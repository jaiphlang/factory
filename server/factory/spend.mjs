// What each provider has spent, per stage, from the run journals: the
// minutes its prompts took (PROMPT_START to PROMPT_END, by step), counted
// on the day the prompt started. `today` is since 00:00 UTC (the runs
// directory's days are UTC days); `week` is the last 7 days. Only runs of
// the served workflows count (an agent's nested `jaiph run` writes its own
// journal), and only prompts that ended. The stage is the run's def
// (agent-policy.mjs stageOfDef: triage, build, rewire, review, integrate),
// else the def name itself (an audit counts under its own def). Runs moved to the archive are not
// read, so with run_retention_days under 7 the week is short.
//
// The result is part of the `readings` every agent stage gets
// (usage.mjs): readings.<provider>.spend = {<stage>: {today, week}}.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { SERVED_ENTRY } from "../workspace/index.mjs";
import { stageOfDef } from "./agent-policy.mjs";

const DAY_MS = 24 * 3600 * 1000;
const WEEK_MS = 7 * DAY_MS;
// Spend is read again at most this often; each journal only when it changed.
const FRESH_MS = 60 * 1000;
const DATE_DIR = /^\d{4}-\d{2}-\d{2}$/;

// The finished prompts of one journal's text: [{ backend, stage, at, end, ok, minutes }].
export function journalPrompts(text) {
  const prompts = [];
  let stage = "";
  let served = false;
  const open = new Map();
  for (const line of String(text).split("\n")) {
    if (!line.trim()) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.type === "RUN_START") {
      served = event.source === SERVED_ENTRY;
      stage = stageOfDef(event.def) || String(event.def ?? "");
    } else if (event.type === "PROMPT_START") {
      open.set(event.step_id ?? "", { backend: String(event.backend ?? ""), at: Date.parse(event.ts) });
    } else if (event.type === "PROMPT_END") {
      const start = open.get(event.step_id ?? "");
      open.delete(event.step_id ?? "");
      const end = Date.parse(event.ts);
      if (!start || !Number.isFinite(start.at) || !Number.isFinite(end)) continue;
      const backend = start.backend || String(event.backend ?? "");
      if (backend) prompts.push({ backend, at: start.at, end, ok: event.status === 0, minutes: Math.max(0, end - start.at) / 60000 });
    }
  }
  return served && stage ? prompts.map((prompt) => ({ ...prompt, stage })) : [];
}

// Sums prompts into { <backend>: { <stage>: { today, week } } }, minutes
// to one decimal.
export function sumSpend(prompts, now) {
  const midnight = Math.floor(now / DAY_MS) * DAY_MS;
  const out = {};
  for (const { backend, stage, at, minutes } of prompts) {
    if (at < now - WEEK_MS || at > now) continue;
    const slot = ((out[backend] ??= {})[stage] ??= { today: 0, week: 0 });
    slot.week += minutes;
    if (at >= midnight) slot.today += minutes;
  }
  for (const stages of Object.values(out)) {
    for (const slot of Object.values(stages)) {
      slot.today = Math.round(slot.today * 10) / 10;
      slot.week = Math.round(slot.week * 10) / 10;
    }
  }
  return out;
}

function dayName(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

// When each provider's last prompt in the window succeeded: { <backend>: ms }.
export function lastSuccesses(prompts) {
  const out = {};
  for (const { backend, end, ok } of prompts) if (ok && end > (out[backend] ?? -Infinity)) out[backend] = end;
  return out;
}

// The prompts in the journals under `runsDir` of the last 7 days, with
// `cache` ({ files: Map }) keeping each journal's prompts until the file
// changes.
export function readPrompts(runsDir, now = Date.now(), cache = { files: new Map() }) {
  const first = dayName(now - WEEK_MS);
  let days = [];
  try {
    days = readdirSync(runsDir).filter((name) => DATE_DIR.test(name) && name >= first);
  } catch {
    return [];
  }
  const prompts = [];
  const seen = new Set();
  for (const day of days) {
    let names = [];
    try {
      names = readdirSync(join(runsDir, day));
    } catch {
      continue;
    }
    for (const name of names) {
      const file = join(runsDir, day, name, "run_summary.jsonl");
      let stamp;
      try {
        const stat = statSync(file);
        stamp = `${stat.size}:${stat.mtimeMs}`;
      } catch {
        continue;
      }
      seen.add(file);
      let entry = cache.files.get(file);
      if (entry?.stamp !== stamp) {
        let text = "";
        try {
          text = readFileSync(file, "utf8");
        } catch {
          continue;
        }
        entry = { stamp, prompts: journalPrompts(text) };
        cache.files.set(file, entry);
      }
      prompts.push(...entry.prompts);
    }
  }
  for (const file of cache.files.keys()) if (!seen.has(file)) cache.files.delete(file);
  return prompts;
}

export function readSpend(runsDir, now = Date.now(), cache = { files: new Map() }) {
  return sumSpend(readPrompts(runsDir, now, cache), now);
}

// The journals' prompts, read at most once a minute.
function scan(factory, now) {
  const state = (factory.spendState ??= { at: -Infinity, spend: {}, ok: {}, cache: { files: new Map() } });
  if (now - state.at < FRESH_MS) return state;
  const prompts = factory.config?.runsDir ? readPrompts(factory.config.runsDir, now, state.cache) : [];
  state.spend = sumSpend(prompts, now);
  state.ok = lastSuccesses(prompts);
  state.at = now;
  return state;
}

// The factory's spend: { <provider>: { <stage>: { today, week } } }.
export function spend(factory, now = Date.now()) {
  return scan(factory, now).spend;
}

// When each provider's last prompt succeeded, in ms: { <provider>: ms }.
export function lastSucceeded(factory, now = Date.now()) {
  return scan(factory, now).ok;
}
