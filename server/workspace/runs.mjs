// Reads Jaiph's durable run contract straight from disk:
//   <runs>/<YYYY-MM-DD>/<HH-MM-SS>-<source>/run_summary.jsonl
// plus per-step .out/.err captures and published artifacts. Every run in the
// directory is browsable, whether the factory, `jaiph run`, or another server
// started it. A run moved to the archive (archive.mjs) is found there,
// marked archived. Nothing here writes, except unpacking a compressed run
// into the archive's cache.

import { createReadStream, existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, sep } from "node:path";

import { Archive } from "./archive.mjs";

const DATE_DIR = /^\d{4}-\d{2}-\d{2}$/;
// The file the workers serve: the source of every run the factory dispatches.
export const SERVED_ENTRY = "factory.jh";
const HEARTBEAT_STALE_MS = 90_000;
const OUTPUT_LIMIT = 400_000;
const STEP_CAPTURE = /^\d{6}-.+\.(out|err)$/;

export function parseLines(text) {
  const events = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      // A line still being written; the next read picks it up.
    }
  }
  return events;
}

export class RunsReader {
  // `archive`: { archiveDir, cacheDir, log } to read and keep the archive.
  constructor(dir, archive = null) {
    this.dir = dir;
    this.archive = archive ? new Archive({ runsDir: dir, ...archive }, archive) : null;
    this.cache = new Map(); // key -> { stamp, summary }
    this.byRunId = new Map(); // run uuid -> Set of keys
  }

  // Keys look like "2026-11-14~14-09-28-factory.jh": the two directory
  // names, which is all that is needed to find the run again. A name never
  // starts with "." or "-", so it is neither hidden nor taken for a tar option.
  parse(key) {
    const [date, name, ...rest] = String(key).split("~");
    if (rest.length || !DATE_DIR.test(date ?? "") || !name || name.includes("/") || name.includes("\\") || /^[.-]/.test(name)) {
      return null;
    }
    return { date, name };
  }

  // The run's directory: in the runs directory, else in the archive.
  resolve(key) {
    const parts = this.parse(key);
    if (!parts) return null;
    const path = join(this.dir, parts.date, parts.name);
    if (existsSync(join(path, "run_summary.jsonl"))) return path;
    return this.archive?.locate(parts.date, parts.name) ?? null;
  }

  // Unpacks a run of a compressed archived day, so resolve() finds it.
  async ready(key) {
    const parts = this.parse(key);
    if (parts && !this.resolve(key)) await this.archive?.open(parts.date, parts.name);
  }

  archived(path) {
    return !path.startsWith(join(this.dir, sep));
  }

  keys() {
    return this.keysIn(this.dir);
  }

  keysIn(dir) {
    if (!existsSync(dir)) return [];
    const keys = [];
    for (const date of readdirSync(dir).filter((entry) => DATE_DIR.test(entry)).sort().reverse()) {
      let names;
      try {
        names = readdirSync(join(dir, date)).sort().reverse();
      } catch {
        continue;
      }
      for (const name of names) keys.push(`${date}~${name}`);
    }
    return keys;
  }

  liveness(path, ended) {
    if (ended) return false;
    try {
      const beat = Number(readFileSync(join(path, "heartbeat"), "utf8").trim());
      return Date.now() - beat < HEARTBEAT_STALE_MS;
    } catch {
      return false;
    }
  }

  summarize(key) {
    const path = this.resolve(key);
    if (!path) return this.packed(key);
    const journal = join(path, "run_summary.jsonl");
    const stat = statSync(journal);
    const archived = this.archived(path);
    const stamp = `${archived}:${stat.size}:${stat.mtimeMs}`;
    const cached = this.cache.get(key);
    if (cached && cached.stamp === stamp && cached.summary.status !== "running") return cached.summary;

    const events = parseLines(readFileSync(journal, "utf8"));
    const start = events.find((event) => event.type === "RUN_START");
    if (!start) return null;
    const end = events.find((event) => event.type === "RUN_END");
    const root = events.find((event) => event.type === "STEP_END" && event.depth === 0);
    const steps = events.filter((event) => event.type === "STEP_END");
    let status = "running";
    if (end || root) status = root && root.status !== 0 ? "failed" : "succeeded";
    else if (!this.liveness(path, false)) status = "interrupted";
    const summary = {
      key,
      run_id: start.run_id,
      def: start.def,
      source: start.source,
      started_at: start.ts,
      ended_at: end?.ts ?? root?.ts ?? null,
      status,
      steps: steps.length,
      failed_steps: steps.filter((event) => event.status !== 0).length,
      prompts: events.filter((event) => event.type === "PROMPT_END").length,
      ...(archived ? { archived: true } : {}),
    };
    this.cache.set(key, { stamp, summary });
    if (!this.byRunId.has(start.run_id)) this.byRunId.set(start.run_id, new Set());
    this.byRunId.get(start.run_id).add(key);
    return summary;
  }

  // A run of a compressed archived day, from the archive's index: what is
  // known without unpacking it.
  packed(key) {
    const row = this.archive?.record(key);
    if (!row || !this.archive.compressed(this.parse(key)?.date)) return null;
    return {
      key, run_id: row.run_id, def: row.def, source: row.source, started_at: row.started_at || null, ended_at: row.ended_at || null,
      status: row.status || "finished", steps: null, failed_steps: 0, prompts: 0, archived: true, compressed: true,
    };
  }

  list({ limit = 50, offset = 0 } = {}) {
    const keys = this.keys();
    const runs = [];
    for (const key of keys.slice(offset, offset + limit)) {
      const summary = this.summarize(key);
      if (summary) runs.push(summary);
    }
    return { runs, total: keys.length, limit, offset };
  }

  // The key of a run directory a worker reported (run_dir in run.json, as
  // the worker sees it: "/runs/2026-11-14/14-09-28-factory.jh" in the
  // agent container), or null.
  keyOfDir(path) {
    const [date, name] = String(path ?? "").split(/[\\/]+/).filter(Boolean).slice(-2);
    return date && name && this.parse(`${date}~${name}`) ? `${date}~${name}` : null;
  }

  // Finds the run the factory dispatched by its uuid. `key`, the directory
  // its worker reported, is taken when it holds that run. Otherwise every
  // directory with the id counts: an agent's nested `jaiph run` inherits the
  // id and writes its own journal, later and from another entry. The rule:
  // the served entry's run of `def` (of any def when none is given), else
  // the earliest RUN_START. New runs appear within a second or two of being
  // started: the 400 newest directories not read yet are read when the
  // ones known do not settle it.
  keyForRunId(runId, { key = null, def = "" } = {}) {
    // A directory's run id never changes: a summary read before will do.
    if (key && (this.cache.get(key)?.summary ?? this.summarize(key))?.run_id === runId) return key;
    const best = () => this.dispatched(runId, def);
    const known = best();
    if (known && known.source === SERVED_ENTRY && (!def || known.def === def)) return known.key;
    for (const each of this.keys().slice(0, 400)) if (!this.cache.has(each)) this.summarize(each);
    return best()?.key ?? null;
  }

  // Of the runs known to carry `runId`, here and in the archive, the one
  // keyForRunId's rule picks; null when there is none.
  dispatched(runId, def) {
    const live = [...(this.byRunId.get(runId) ?? [])].map((key) => this.cache.get(key)?.summary).filter((run) => run?.run_id === runId);
    const keys = new Set(live.map((run) => run.key));
    const runs = [...live, ...(this.archive?.runsFor(runId) ?? []).filter((row) => !keys.has(row.key))];
    const served = runs.filter((run) => run.source === SERVED_ENTRY && (!def || run.def === def));
    const time = (run) => Date.parse(run.started_at) || Infinity;
    const order = (a, b) => time(a) - time(b) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    return (served.length ? served : runs).sort(order)[0] ?? null;
  }

  // A run's journal events, for the watchdog, which reads every run in
  // flight each tick. `stamp` is the one it got last time: when the file
  // has not changed since, `events` is null and nothing is parsed.
  journal(key, stamp = "") {
    const path = this.resolve(key);
    if (!path) return null;
    const file = join(path, "run_summary.jsonl");
    const stat = statSync(file);
    const now = `${stat.size}:${stat.mtimeMs}`;
    return { stamp: now, events: now === stamp ? null : parseLines(readFileSync(file, "utf8")) };
  }

  // What a run's steps have printed so far, for the watchdog and the
  // doctor: { bytes, at }, the size of its prompt and script captures
  // (.out and .err) and the newest file time among them. A def's own
  // capture repeats its steps' output and its log lines, so it is left out.
  output(key) {
    const path = this.resolve(key);
    if (!path) return null;
    let bytes = 0;
    let at = 0;
    for (const name of readdirSync(path)) {
      if (!STEP_CAPTURE.test(name) || name.includes("-def__")) continue;
      try {
        const stat = statSync(join(path, name));
        bytes += stat.size;
        at = Math.max(at, stat.mtimeMs);
      } catch {
        // Gone between the listing and the stat.
      }
    }
    return { bytes, at };
  }

  detail(key) {
    const path = this.resolve(key);
    const summary = path && this.summarize(key);
    if (!summary) return null;
    const events = parseLines(readFileSync(join(path, "run_summary.jsonl"), "utf8"));
    const steps = new Map();
    const timeline = [];
    for (const event of events) {
      if (event.type === "STEP_START" || event.type === "STEP_END") {
        const step = steps.get(event.id) ?? {
          id: event.id,
          parent_id: event.parent_id,
          seq: event.seq,
          depth: event.depth,
          kind: event.kind,
          name: event.name,
          params: event.params ?? [],
          started_at: event.ts,
          status: null,
          elapsed_ms: null,
        };
        if (event.type === "STEP_END") {
          step.status = event.status;
          step.elapsed_ms = event.elapsed_ms;
          step.ended_at = event.ts;
          step.has_out = Boolean(event.out_content);
          step.has_err = Boolean(event.err_content);
        }
        steps.set(event.id, step);
      } else if (event.type === "PROMPT_START") {
        const step = steps.get(event.step_id);
        if (step) {
          step.backend = event.backend;
          step.model = event.model;
          step.preview = event.preview;
        }
      } else if (event.type === "LOG" || event.type === "LOGERR" || event.type === "LOGWARN") {
        timeline.push({ type: event.type, at: event.ts, depth: event.depth ?? 0, message: event.message });
      } else if (event.type?.startsWith("INBOX_")) {
        timeline.push({ type: event.type, at: event.ts, depth: 0, message: `${event.channel ?? ""} ${event.target ?? ""}`.trim() });
      }
    }
    let result = null;
    try {
      result = readFileSync(join(path, "return_value.txt"), "utf8").slice(0, OUTPUT_LIMIT);
    } catch {
      // Only `jaiph run` writes a return value file.
    }
    return {
      ...summary,
      steps: [...steps.values()].sort((a, b) => a.seq - b.seq),
      timeline,
      artifacts: this.artifacts(key),
      result,
    };
  }

  // The raw capture of one step. `stream` is "out" or "err".
  stepOutput(key, seq, stream) {
    const path = this.resolve(key);
    if (!path || !/^\d+$/.test(String(seq)) || !["out", "err"].includes(stream)) return null;
    const prefix = `${String(seq).padStart(6, "0")}-`;
    const name = readdirSync(path).find((entry) => entry.startsWith(prefix) && entry.endsWith(`.${stream}`));
    if (!name) return null;
    const file = join(path, name);
    const size = statSync(file).size;
    const text = readFileSync(file, "utf8");
    return { name, size, truncated: text.length > OUTPUT_LIMIT, text: text.slice(-OUTPUT_LIMIT) };
  }

  artifacts(key) {
    const path = this.resolve(key);
    if (!path) return [];
    const root = join(path, "artifacts");
    const found = [];
    const walk = (dir, prefix) => {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (found.length >= 500) return;
        const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) walk(join(dir, entry.name), relative);
        else if (entry.isFile()) found.push({ path: relative, size: statSync(join(dir, entry.name)).size });
      }
    };
    walk(root, "");
    return found;
  }

  // Resolves one artifact for download. Symlinks are followed and then
  // checked, so a link pointing out of the artifacts directory is refused.
  artifactFile(key, relative) {
    const path = this.resolve(key);
    if (!path) return null;
    const root = join(path, "artifacts");
    try {
      const realRoot = realpathSync(root);
      const real = realpathSync(join(root, relative));
      if (!real.startsWith(realRoot + sep) || !statSync(real).isFile()) return null;
      return { file: real, size: statSync(real).size };
    } catch {
      return null;
    }
  }

  readArtifact(key, relative, limit = 2_000_000) {
    const found = this.artifactFile(key, relative);
    if (!found || found.size > limit) return null;
    return readFileSync(found.file, "utf8");
  }

  stream(file) {
    return createReadStream(file);
  }
}
