// Runs that a worker keeps itself: on a remote host, or inside a local
// Docker agent container (runsViaApi in workers/commands.mjs). This reader copies what it
// needs through the worker's API (over the ssh tunnel, or to the container's
// local port) into a directory shaped like the runs directory, and reads
// that with RunsReader's own code, so the runs page, the watchdog and the
// gates see them as any other run. A remote worker's copies go to their own
// cache directory; a local container's go into the runs directory itself.
// Runs of a worker that shares the runs directory are read from it as ever.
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

// The run id a copied journal belongs to, or "" when there is none yet.
function journalRunId(file) {
  try {
    return parseLines(readFileSync(file, "utf8").slice(0, 64 * 1024)).find((event) => event.run_id)?.run_id ?? "";
  } catch {
    return "";
  }
}

const safe = (path) => path && !path.startsWith("/") && !path.includes("\\") && path.split("/").every((part) => part && part !== "." && part !== "..");

// The whole lines of `text`: one still being written is left for the next pull.
function wholeLines(text) {
  const end = text.lastIndexOf("\n");
  return end < 0 ? "" : text.slice(0, end + 1);
}

export class RemoteRuns extends RunsReader {
  // `cacheDir`: where the copies go. `workers`: Workers, set by the caller;
  // it says which worker serves a run. `viaApi(worker)`: whether that
  // worker keeps its runs, so they are copied from its API.
  // `deletes(worker)`: whether that worker's copy of a settled run is deleted.
  constructor(dir, archive, { cacheDir, workers = null, viaApi = (worker) => worker?.connector?.facts.sharesRunsDirectory === false, deletes = () => false, log = () => {} }) {
    super(dir, archive);
    this.cacheDir = cacheDir;
    this.workers = workers;
    this.viaApi = viaApi;
    this.deletes = deletes;
    this.log = log;
    // What each remote run has printed: key -> { bytes, at }.
    this.printed = new Map();
    this.flights = new Map();
    // Run ids whose finished copy was verified whole in this process: only
    // these are ever deleted from their worker.
    // Run id -> the directory of that copy.
    this.pulled = new Map();
    // The directory of a run in flight, worked out from its journal: jaiph
    // reports run_dir only once a run has ended. Run id -> key.
    this.keysById = new Map();
    this.prune();
  }

  // Copies older than two weeks are dropped; the worker has the originals.
  // Copies kept in the runs directory itself are archived like any run.
  prune() {
    if (this.cacheDir === this.dir) return;
    const limit = new Date(Date.now() - KEEP_DAYS * 86400000).toISOString().slice(0, 10);
    for (const key of this.keysIn(this.cacheDir)) {
      const date = key.split("~")[0];
      if (date < limit) rmSync(join(this.cacheDir, date), { recursive: true, force: true });
    }
  }

  keys() {
    if (this.cacheDir === this.dir) return super.keys();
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

  // Whether `worker` keeps its runs, so settle copies them here first.
  keeps(worker) {
    return Boolean(worker) && this.viaApi(worker);
  }

  // Copies run `run` (what the worker reports) of active `entry` from its
  // worker. Resolves true when it did; for a finished run, true means the
  // journal and every listed artifact arrived whole, false that something is
  // missing or cut short (the caller pulls again). A run in flight is copied
  // in the background and a second call joins it; a finished one waits for
  // the one in flight, then copies again in full. Rejects when the worker
  // cannot be reached, which the caller treats as no answer.
  pull(entry, run) {
    const worker = this.workers?.byRun(entry);
    if (!this.keeps(worker) || !run?.run_id) return Promise.resolve(false);
    const finished = run.status !== "running";
    // One flight per run, whether or not its directory is known yet.
    const id = run.run_id;
    const flight = this.flights.get(id);
    if (flight && !finished) return flight;
    const next = (flight ?? Promise.resolve()).catch(() => {}).then(() => this.copy(worker, run, entry, finished))
      .finally(() => { if (this.flights.get(id) === next) this.flights.delete(id); });
    this.flights.set(id, next);
    return next;
  }

  async copy(worker, run, entry, finished) {
    const got = await rawGet(worker, `/runs/${encodeURIComponent(run.run_id)}/events`, { limit: EVENTS_LIMIT, until: finished ? 30000 : 6000 });
    if (!got) return false;
    // A journal cut by `until` or the limit is a partial copy of a finished run.
    let whole = !got.cut && !got.truncated;
    const text = wholeLines(got.data.toString("utf8"));
    const key = this.ownKey(this.keyOfDir(run.run_dir) ?? entry?.key ?? this.keysById.get(run.run_id) ?? this.keyFromJournal(text, run.run_id), run.run_id);
    if (!key) return false;
    this.keysById.set(run.run_id, key);
    if (finished) this.keysById.delete(run.run_id);
    const parts = this.parse(key);
    const dir = join(this.cacheDir, parts.date, parts.name);
    // A folder that holds another run is never written to.
    const holder = journalRunId(join(dir, "run_summary.jsonl"));
    if (holder && holder !== run.run_id) {
      this.log(`${worker.label}: the folder ${key} holds run ${holder}, so run ${run.run_id} was not copied into it`);
      this.pulled.delete(run.run_id);
      return false;
    }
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
    if (!finished) return true;
    whole = (await this.artifactsOf(worker, run, dir)) && whole;
    // Settle reads the directory this copy went to.
    if (entry) entry.key = key;
    if (whole) {
      this.pulled.set(run.run_id, dir);
    } else {
      this.pulled.delete(run.run_id);
    }
    return whole;
  }

  // The folder a copied container run lives in, from first copy to last:
  // <HH-MM-SS>-<source>-<first 8 hex of the run id>. Two runs that start in
  // the same second, or a host worker's run of that second, never share one.
  // A name that already ends so is kept. Null when `key` is.
  ownKey(key, runId) {
    const parts = key && this.parse(key);
    if (!parts) return null;
    const suffix = String(runId).replaceAll("-", "").slice(0, 8);
    if (!/^[0-9a-f]{8}$/.test(suffix)) return key;
    return parts.name.endsWith(`-${suffix}`) ? key : `${parts.date}~${parts.name}-${suffix}`;
  }

  // jaiph names a run's directory <date>/<HH-MM-SS>-<source> from the
  // RUN_START event (UTC), the layout RunsReader reads. Null when the journal
  // has no start yet or the name would not parse.
  keyFromJournal(text, runId) {
    const start = parseLines(text.slice(0, 64 * 1024)).find((event) => event.type === "RUN_START" && event.run_id === runId);
    const ts = String(start?.ts ?? "");
    const source = String(start?.source ?? "").split("/").pop();
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(ts) || !source) return null;
    const key = `${ts.slice(0, 10)}~${ts.slice(11, 19).replaceAll(":", "-")}-${source}`;
    return this.parse(key) ? key : null;
  }

  // After run `run` has settled, the copy here is the one the factory uses:
  // `worker` is told to delete its own (DELETE /runs/{id}, jaiph 0.16.4 and
  // later). An older jaiph answers 404 or 405; any failure leaves the run on
  // the worker, to go when its container does. A run is deleted only after
  // a verified full pull in this process; after a restart, or when anything
  // is missing, it stays. Never throws.
  async release(worker, run) {
    if (!worker || !run?.run_id || !this.deletes(worker)) return false;
    const copy = this.pulled.get(run.run_id);
    if (!copy) {
      this.log(`${worker.label} keeps run ${run.run_id}: its copy here was not verified complete in this session`);
      return false;
    }
    if (journalRunId(join(copy, "run_summary.jsonl")) !== run.run_id) {
      this.log(`${worker.label} keeps run ${run.run_id}: the folder of its copy does not hold that run`);
      return false;
    }
    try {
      const status = await rawDelete(worker, `/runs/${encodeURIComponent(run.run_id)}`);
      if (![204, 404, 405].includes(status)) this.log(`${worker.label} did not delete run ${run.run_id}: ${status}`);
      if (status === 204) this.pulled.delete(run.run_id);
      return status === 204;
    } catch {
      return false;
    }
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

  // Copies the artifacts of a finished run. Resolves true when the listing
  // arrived whole and every listed artifact is here at its listed size. A 200
  // with an empty list is a run with no artifacts; a 404 on the listing is a
  // worker that does not know the run.
  async artifactsOf(worker, run, dir) {
    const id = encodeURIComponent(run.run_id);
    const listed = await rawGet(worker, `/runs/${id}/artifacts`, { limit: 5_000_000 });
    if (!listed) {
      this.log(`${worker.label} has no artifact listing for run ${run.run_id}`);
      return false;
    }
    if (listed.cut || listed.truncated) return false;
    let list = [];
    try {
      const json = JSON.parse(listed.data.toString("utf8"));
      list = Array.isArray(json) ? json : json.artifacts ?? json.files ?? [];
    } catch {
      return false;
    }
    if (!Array.isArray(list)) return false;
    let whole = true;
    for (const item of list) {
      const path = typeof item === "string" ? item : String(item?.path ?? item?.name ?? "");
      if (!safe(path)) continue;
      const file = join(dir, "artifacts", path);
      const size = typeof item?.size === "number" ? item.size : null;
      if (size !== null && existsSync(file) && statSync(file).size === size) continue;
      const got = await rawGet(worker, `/runs/${id}/artifacts/${path.split("/").map(encodeURIComponent).join("/")}`, { limit: ARTIFACT_LIMIT, until: 300000 });
      if (!got) {
        whole = false;
        continue;
      }
      if (got.truncated) {
        this.log(`artifact ${path} of run ${run.run_id} is over ${Math.round(ARTIFACT_LIMIT / 1e6)} MB and was not copied`);
        whole = false;
        continue;
      }
      if (got.cut || (size !== null && got.data.length !== size)) {
        this.log(`artifact ${path} of run ${run.run_id} arrived ${got.data.length} bytes${size === null ? " and was cut short" : ` of ${size}`}`);
        whole = false;
        continue;
      }
      write(file, got.data);
    }
    return whole;
  }
}

// One GET on `worker`'s API, as bytes. `until`: stop reading after this many
// ms and keep what came (a journal still being written). `limit`: stop at
// this many bytes and say so; `cut` says `until` ended the read. Returns null on a 404. A connection that fails
// throws an error with `timeout` set, the way a call that got no answer
// does, so the caller leaves the run alone.
export async function rawGet(worker, path, { limit = 2_000_000, until = 8000 } = {}) {
  if (!worker.url) throw Object.assign(new Error(worker.error || `${worker.label} is not running`), { timeout: true });
  const chunks = [];
  let size = 0;
  let truncated = false;
  let cut = false;
  let timer;
  try {
    const response = await fetch(`${worker.url}${path}`, {
      headers: worker.token ? { authorization: `Bearer ${worker.token}` } : {},
      signal: AbortSignal.timeout(until + 5000),
    });
    if (response.status === 404) return null;
    if (!response.ok) throw Object.assign(new Error(`${worker.label} GET ${path}: ${response.status}`), { status: response.status });
    const reader = response.body.getReader();
    const late = new Promise((wake) => { timer = setTimeout(() => wake({ done: true, late: true }), until); });
    for (;;) {
      const { value, done, late: ended } = await Promise.race([reader.read(), late]);
      if (ended) cut = true;
      if (done) break;
      size += value.length;
      if (size > limit) { truncated = true; break; }
      chunks.push(value);
    }
    reader.cancel().catch(() => {});
  } catch (error) {
    if (error.status) throw error;
    throw Object.assign(new Error(`${worker.label} did not answer ${path}: ${error.cause?.message ?? error.message}`), { timeout: true });
  } finally {
    clearTimeout(timer);
  }
  return { data: Buffer.concat(chunks), truncated, cut };
}

// One DELETE on `worker`'s API. Resolves the status; throws when there is no answer.
async function rawDelete(worker, path) {
  if (!worker.url) throw new Error(`${worker.label} is not running`);
  const response = await fetch(`${worker.url}${path}`, {
    method: "DELETE",
    headers: worker.token ? { authorization: `Bearer ${worker.token}` } : {},
    signal: AbortSignal.timeout(10000),
  });
  await response.arrayBuffer().catch(() => {});
  return response.status;
}
