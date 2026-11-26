// Run journals for the improvement digest: the runs directory and the archive,
// including one tar.gz per compressed day. Symlinks are never followed.
// A missing directory or a run that vanishes mid-read is skipped.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const JOURNAL = /^\d{4}-\d{2}-\d{2}\/[^/]+\/run_summary\.jsonl$/;
const PATH_TOKEN = /^[\w.@/+-]{1,200}$/;

const clip = (text, max = 160) => {
  const line = String(text ?? "").replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

const stamp = (value) => {
  const parsed = Date.parse(value ?? "");
  return Number.isFinite(parsed) ? parsed : null;
};

// A date directory, or a compressed day, might hold a run from the window.
// The run's own timestamp decides after that.
function dayInRange(name, since) {
  const day = Date.parse(`${name.slice(0, 10)}T00:00:00Z`);
  return Number.isFinite(day) && day >= since - 86400000;
}

function tarJournals(file) {
  let names = "";
  try {
    names = execFileSync("tar", ["-tzf", file], { encoding: "utf8", timeout: 20000, maxBuffer: 4_000_000 });
  } catch {
    return [];
  }
  const found = [];
  for (const name of names.split("\n")) {
    if (!JOURNAL.test(name)) continue;
    try {
      found.push(execFileSync("tar", ["-xOzf", file, name], { encoding: "utf8", timeout: 20000, maxBuffer: 1_000_000 }));
    } catch {
      // One unreadable member leaves the rest of the day.
    }
  }
  return found;
}

function journalsIn(root, since) {
  const found = [];
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    if (entry.isFile() && entry.name.endsWith(".tar.gz") && dayInRange(entry.name, since)) {
      found.push(...tarJournals(join(root, entry.name)));
      continue;
    }
    if (!entry.isDirectory() || !DAY.test(entry.name) || !dayInRange(entry.name, since)) continue;
    let runs;
    try {
      runs = readdirSync(join(root, entry.name), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const run of runs) {
      if (run.isSymbolicLink() || !run.isDirectory()) continue;
      const file = join(root, entry.name, run.name, "run_summary.jsonl");
      if (!existsSync(file)) continue;
      try {
        found.push(readFileSync(file, "utf8").slice(0, 1_000_000));
      } catch {
        // Vanished between the listing and the read.
      }
    }
  }
  return found;
}

// Directories that hold YYYY-MM-DD run days. An archive mount holds them
// under runs/. The same path passed twice is read once.
function runRoots(dirs) {
  const seen = new Set();
  const roots = [];
  for (const dir of dirs) {
    if (!dir) continue;
    for (const candidate of [dir, join(dir, "runs")]) {
      if (seen.has(candidate) || !existsSync(candidate)) continue;
      seen.add(candidate);
      let names = [];
      try {
        names = readdirSync(candidate);
      } catch {
        continue;
      }
      if (names.some((name) => DAY.test(name) || name.endsWith(".tar.gz"))) roots.push(candidate);
    }
  }
  return roots;
}

export function hasRuns(dirs) {
  return runRoots(dirs).length > 0;
}

function linesOf(text) {
  const events = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      // A torn line is not a run.
    }
  }
  return events;
}

function conflictFiles(text) {
  const at = text.toLowerCase().indexOf("conflicts in:");
  if (at === -1) return [];
  const files = [];
  for (const token of text.slice(at + "conflicts in:".length).split(/[\s,]+/)) {
    const file = token.trim().replace(/^[`'"[(]+|[`'")\].:]+$/g, "");
    if (PATH_TOKEN.test(file) && (file.includes("/") || file.includes("."))) files.push(file);
  }
  return files;
}

function elapsed(event, starts) {
  const given = Number(event.elapsed_ms);
  if (Number.isFinite(given) && given >= 0) return given;
  const start = starts.get(event.id);
  const end = stamp(event.ts);
  return start != null && end != null ? Math.max(0, end - start) : 0;
}

// One journal, or null when it starts outside the window or has no run id.
function summarize(text, since, until) {
  const events = linesOf(text);
  const start = events.find((event) => event.type === "RUN_START");
  const opened = stamp(start?.ts);
  if (!start?.run_id || opened == null || opened < since || opened > until) return null;
  const starts = new Map();
  let agent = 0;
  let sawPrompt = false;
  let promptAt = null;
  const failures = [];
  const conflicts = [];
  let repairs = 0;
  const stages = [];
  for (const event of events) {
    if (event.type === "STEP_START" && event.id) starts.set(event.id, stamp(event.ts));
    if (event.type === "PROMPT_START") promptAt = stamp(event.ts);
    if (event.type === "PROMPT_END") {
      const end = stamp(event.ts);
      const given = Number(event.elapsed_ms);
      agent += Number.isFinite(given) ? given : promptAt != null && end != null ? Math.max(0, end - promptAt) : 0;
      sawPrompt = true;
      promptAt = null;
    }
    const message = String(event.message ?? event.error ?? "");
    if (event.type === "STEP_END") {
      const span = elapsed(event, starts);
      stages.push({ stage: String(event.name || "step"), wall: span, agent: event.kind === "prompt" ? span : 0 });
      if (event.status) {
        const detail = clip(message, 80);
        failures.push(clip(`${event.kind || "step"} ${event.name || "?"} exit ${event.status}${detail ? `: ${detail}` : ""}`));
      }
    }
    if (/conflicts in:/i.test(message)) conflicts.push(...conflictFiles(message));
    if (/\b(repair|recover)/i.test(message)) repairs += 1;
  }
  if (!sawPrompt) agent = stages.reduce((sum, stage) => sum + stage.agent, 0);
  const root = [...events].reverse().find((event) => event.type === "STEP_END" && event.depth === 0);
  let wall = Number(root?.elapsed_ms);
  if (!Number.isFinite(wall)) {
    const end = stamp(events.at(-1)?.ts);
    wall = end != null ? Math.max(0, end - opened) : 0;
  }
  return {
    run: String(start.run_id), def: String(start.def || "unknown"), failed: root ? root.status !== 0 : failures.length > 0,
    wall: Math.round(wall), agent: Math.round(agent), failures, conflicts, repairs, stages,
  };
}

// Every run in `dirs` that started inside [since, until], one per run id.
export function readRuns(dirs, since, until) {
  const seen = new Set();
  const runs = [];
  for (const text of runRoots(dirs).flatMap((root) => journalsIn(root, since))) {
    const run = summarize(text, since, until);
    if (!run || seen.has(run.run)) continue;
    seen.add(run.run);
    runs.push(run);
  }
  return runs;
}
