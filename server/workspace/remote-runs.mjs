// Runs that live on a remote worker host. The worker keeps each run's
// journal and artifacts on its own disk; this reader copies what it needs
// through the worker's API (over the ssh tunnel) into a cache directory
// shaped like the runs directory, and reads that with RunsReader's own code,
// so the runs page, the watchdog and the gates see them as any other run.
// Runs of a worker on this machine are read from the runs directory as ever.
//
// A run in flight is copied again on every pull, so its journal and the
// size of what it has printed follow the run. A run that has finished is
// copied in full, artifacts included, before it settles: the caller waits
// for that pull (settle.mjs), so a patch that appeared after the last look
// is there when the gates read it.

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";

import { RunsReader, parseLines } from "./runs.mjs";

const EVENTS_LIMIT = 50_000_000;
const ARTIFACT_LIMIT = 256_000_000;
const KEEP_DAYS = 14;
// What an event or the run itself carries that an agent has printed.
const PRINTED_FIELDS = ["out_content", "err_content", "text", "chunk", "delta", "output"];
const RUN_STREAMS = ["stdout", "stderr", "log", "output"];

function write(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  const part = `${file}.part`;
  writeFileSync(part, data);
  renameSync(part, file);
}

const safe = (path) => path && !path.startsWith("/") && !path.includes("\\") && path.split("/").every((part) => part && part !== "." && part !== "..");

// The whole lines of `text`: one still being written is left for the next pull.
function wholeLines(text) {
  const end = text.lastIndexOf("\n");
  return end < 0 ? "" : text.slice(0, end + 1);
}

export class RemoteRuns extends RunsReader {
  // `cacheDir`: where the copies go. `workers`: Workers, set by the caller;
  // it says which worker serves a run and does the reads (rawGet).
  constructor(dir, archive, { cacheDir, workers = null, log = () => {} }) {
    super(dir, archive);
    this.cacheDir = cacheDir;
    this.workers = workers;
    this.log = log;
    // What each remote run has printed: key -> { bytes, at }.
    this.printed = new Map();
    this.flights = new Map();
    this.prune();
  }

  // Copies older than two weeks are dropped; the worker has the originals.
  prune() {
    const limit = new Date(Date.now() - KEEP_DAYS * 86400000).toISOString().slice(0, 10);
    for (const key of this.keysIn(this.cacheDir)) {
      const date = key.split("~")[0];
      if (date < limit) rmSync(join(this.cacheDir, date), { recursive: true, force: true });
    }
  }

  keys() {
    return [...new Set([...this.keysIn(this.dir), ...this.keysIn(this.cacheDir)])].sort().reverse();
  }

  resolve(key) {
    const parts = this.parse(key);
    if (!parts) return null;
    const own = join(this.dir, parts.date, parts.name);
    if (existsSync(join(own, "run_summary.jsonl"))) return own;
    const copy = join(this.cacheDir, parts.date, parts.name);
    if (existsSync(join(copy, "run_summary.jsonl"))) return copy;
    return super.resolve(key);
  }

  archived(path) {
    return super.archived(path) && !path.startsWith(join(this.cacheDir, sep));
  }

  // What a remote run has printed so far, from its journal and the run's own
  // output, including a prompt still in progress. Other runs: their captures.
  output(key) {
    return this.printed.get(key) ?? super.output(key);
  }

  // Copies run `run` (what the worker reports) of active `entry` from its
  // worker. Resolves true when it did. A run in flight is copied in the
  // background and a second call joins it; a finished one waits for the one
  // in flight, then copies again in full. Rejects when the worker cannot be
  // reached, which the caller treats as no answer.
  pull(entry, run) {
    const worker = this.workers?.byRun(entry);
    const key = this.keyOfDir(run?.run_dir) ?? entry.key ?? null;
    if (!worker?.remote || !key || !run) return Promise.resolve(false);
    const finished = run.status !== "running";
    const flight = this.flights.get(key);
    if (flight && !finished) return flight;
    const next = (flight ?? Promise.resolve()).catch(() => {}).then(() => this.copy(worker, run, key, finished))
      .finally(() => { if (this.flights.get(key) === next) this.flights.delete(key); });
    this.flights.set(key, next);
    return next;
  }

  async copy(worker, run, key, finished) {
    const parts = this.parse(key);
    const dir = join(this.cacheDir, parts.date, parts.name);
    const got = await worker.rawGet(`/runs/${encodeURIComponent(run.run_id)}/events`, { limit: EVENTS_LIMIT, until: finished ? 30000 : 6000 });
    if (!got) return false;
    const text = wholeLines(got.data.toString("utf8"));
    const journal = join(dir, "run_summary.jsonl");
    let before = "";
    try {
      before = readFileSync(journal, "utf8");
    } catch {
      // First copy.
    }
    const events = parseLines(text);
    if (text && text !== before) {
      write(journal, text);
      this.captures(dir, events);
    }
    if (!finished) write(join(dir, "heartbeat"), String(Date.now()));
    this.measure(key, events, run);
    if (finished) await this.artifactsOf(worker, run, dir);
    return true;
  }

  // The captures of each finished step, so a step's output shows in the run.
  captures(dir, events) {
    for (const event of events) {
      if (event.type !== "STEP_END" || !Number.isInteger(event.seq)) continue;
      for (const [stream, content] of [["out", event.out_content], ["err", event.err_content]]) {
        if (typeof content === "string" && content) write(join(dir, `${String(event.seq).padStart(6, "0")}-step.${stream}`), content);
      }
    }
  }

  // The size of everything printed so far. The time moves when it grows.
  measure(key, events, run) {
    let bytes = 0;
    for (const event of events) for (const field of PRINTED_FIELDS) if (typeof event[field] === "string") bytes += event[field].length;
    for (const field of RUN_STREAMS) if (typeof run[field] === "string") bytes += run[field].length;
    const last = this.printed.get(key);
    this.printed.set(key, { bytes, at: last && last.bytes === bytes ? last.at : Date.now() });
  }

  async artifactsOf(worker, run, dir) {
    const id = encodeURIComponent(run.run_id);
    const listed = await worker.rawGet(`/runs/${id}/artifacts`, { limit: 5_000_000 });
    if (!listed) return;
    let list = [];
    try {
      const json = JSON.parse(listed.data.toString("utf8"));
      list = Array.isArray(json) ? json : json.artifacts ?? json.files ?? [];
    } catch {
      return;
    }
    for (const item of list.slice(0, 500)) {
      const path = typeof item === "string" ? item : String(item?.path ?? item?.name ?? "");
      if (!safe(path)) continue;
      const file = join(dir, "artifacts", path);
      if (typeof item?.size === "number" && existsSync(file) && statSync(file).size === item.size) continue;
      const got = await worker.rawGet(`/runs/${id}/artifacts/${path.split("/").map(encodeURIComponent).join("/")}`, { limit: ARTIFACT_LIMIT, until: 300000 });
      if (!got) continue;
      if (got.truncated) {
        this.log(`artifact ${path} of run ${run.run_id} is over ${Math.round(ARTIFACT_LIMIT / 1e6)} MB and was not copied`);
        continue;
      }
      write(file, got.data);
    }
  }
}
