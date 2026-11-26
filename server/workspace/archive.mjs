// The run archive: old run journals move out of the runs directory, which
// `jaiph serve` reads in full at every start, into
//
//   <state>/archive/runs/<YYYY-MM-DD>/<run>/   the runs directory's layout
//   <state>/archive/runs/<YYYY-MM-DD>.tar.gz   a day compressed under the cap
//   <state>/archive/index.csv                  one row per archived run
//
// The control plane is the only writer; the agent container mounts it
// read-only at /archive. Which runs move is decided in retention.mjs. A
// compressed run is unpacked on demand under <state>/archive-open, a cache
// cleared on every pass, so the same readers work for every run.

import { existsSync, readFileSync, statSync } from "node:fs";
import { appendFile, cp, lstat, mkdir, open, readdir, readFile, rename, rm, rmdir } from "node:fs/promises";
import { join } from "node:path";

import { csvLine, parseCsv } from "../core/csv.mjs";
import { archiveDays, bytesOf, compressDay, deleteDay, sameTree, tar, treeOf } from "./archive-days.mjs";
import { archiveNote, isOld, nextArchiveStep, planMoves } from "./retention.mjs";

const DATE_DIR = /^\d{4}-\d{2}-\d{2}$/;
const INDEX = ["run_id", "key", "def", "source", "status", "started_at", "ended_at", "archived_at"];
const UNFINISHED = new Set(["running", "queued", "pending"]);
const HEAD_BYTES = 8192;

// The first and last bytes of a regular file; "" for anything else.
async function ends(path, bytes = HEAD_BYTES) {
  let handle;
  try {
    if (!(await lstat(path)).isFile()) return { head: "", tail: "" };
    handle = await open(path, "r");
    const { size } = await handle.stat();
    const read = async (position) => {
      const buffer = Buffer.alloc(Math.min(bytes, size));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      return buffer.subarray(0, bytesRead).toString("utf8");
    };
    return { head: await read(0), tail: await read(Math.max(0, size - bytes)) };
  } catch {
    return { head: "", tail: "" };
  } finally {
    await handle?.close();
  }
}

// When the run last wrote anything: the newest of its directory, journal,
// record and heartbeat. null when it is gone.
async function lastWrite(path) {
  let newest = null;
  for (const name of ["", "run_summary.jsonl", "run.json", "heartbeat"]) {
    const stat = await lstat(join(path, name)).catch(() => null);
    if (stat) newest = Math.max(newest ?? 0, stat.mtimeMs);
    else if (!name) return null;
  }
  return newest;
}

// What the archive index keeps, and whether the run finished: jaiph's
// run.json says so, or a RUN_END at the end of the journal.
async function describe(path) {
  let record = {};
  try {
    const file = join(path, "run.json");
    if ((await lstat(file)).isFile()) record = JSON.parse(await readFile(file, "utf8"));
  } catch {
    // No record, or one that is not a plain file.
  }
  const { head, tail } = await ends(join(path, "run_summary.jsonl"));
  let start = {};
  try {
    start = JSON.parse(head.split("\n")[0]);
  } catch {
    // No journal, or a first line still being written.
  }
  const status = typeof record.status === "string" ? record.status : "";
  const ended = tail.includes('"type":"RUN_END"');
  return {
    run_id: String(record.run_id ?? start.run_id ?? ""),
    def: String(record.def ?? start.def ?? ""),
    source: String(start.source ?? ""),
    status,
    started_at: String(record.started_at ?? start.ts ?? ""),
    ended_at: String(record.ended_at ?? ""),
    finished: Boolean((status && !UNFINISHED.has(status)) || ended),
  };
}

export class Archive {
  // rename is replaceable so a test can take the cross-filesystem path.
  constructor({ runsDir, archiveDir, cacheDir }, { log = () => {}, rename: move = rename } = {}) {
    this.runsDir = runsDir;
    this.dir = archiveDir;
    this.root = join(archiveDir, "runs");
    this.partialDir = join(archiveDir, "partial");
    this.indexFile = join(archiveDir, "index.csv");
    this.cacheRoot = join(cacheDir, "runs");
    this.cacheDir = cacheDir;
    this.log = log;
    this.rename = move;
    // Bytes of each uncompressed day, filled the first time the cap is checked.
    this.sizes = new Map();
    this.index = { stamp: "", byRunId: new Map(), byKey: new Map() };
    this.opening = new Map();
  }

  // The runs directly inside the runs directory: real directories in a date
  // directory, never symlinks. Old ones are described for the plan.
  async scan({ now, days }) {
    let dates;
    try {
      dates = await readdir(this.runsDir, { withFileTypes: true });
    } catch {
      return [];
    }
    const runs = [];
    for (const date of dates) {
      if (!date.isDirectory() || !DATE_DIR.test(date.name)) continue;
      const names = await readdir(join(this.runsDir, date.name), { withFileTypes: true }).catch(() => []);
      for (const entry of names) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        const path = join(this.runsDir, date.name, entry.name);
        const mtimeMs = await lastWrite(path);
        if (mtimeMs === null) continue;
        const run = { date: date.name, name: entry.name, mtimeMs };
        runs.push(isOld(mtimeMs, { now, days }) ? { ...run, ...(await describe(path)) } : run);
      }
    }
    return runs;
  }

  // Moves every run the plan does not keep. Returns { count, bytes, note },
  // note being the Activity sentence.
  async move({ now = Date.now(), days, keep = new Set() }) {
    await mkdir(this.root, { recursive: true });
    await rm(this.partialDir, { recursive: true, force: true });
    const { move } = planMoves(await this.scan({ now, days }), { now, days, keep });
    let count = 0;
    let bytes = 0;
    for (const run of move) {
      const moved = await this.moveOne(run).catch((error) => {
        this.log(`could not archive run ${run.date}/${run.name}: ${error.message}; it stays in place`);
        return null;
      });
      if (moved === null) continue;
      count += 1;
      bytes += moved;
    }
    // Emptied date directories go; one with anything left in it stays.
    for (const date of new Set(move.map((run) => run.date))) await rmdir(join(this.runsDir, date)).catch(() => {});
    return { count, bytes, note: archiveNote(count, days, bytes) };
  }

  // The bytes moved, or null when nothing moved (the run vanished, or is
  // already in the archive).
  async moveOne(run) {
    const source = join(this.runsDir, run.date, run.name);
    const day = join(this.root, run.date);
    const target = join(day, run.name);
    if (!(await lstat(source).catch(() => null))?.isDirectory()) return null;
    if (await lstat(target).catch(() => null)) {
      this.log(`run ${run.date}/${run.name} is already in the archive; it stays in place`);
      return null;
    }
    const tree = await treeOf(source);
    if (!tree) return null;
    await mkdir(day, { recursive: true });
    try {
      await this.rename(source, target);
    } catch (error) {
      if (error.code === "ENOENT") return null;
      if (error.code !== "EXDEV") throw error;
      await this.copyVerified(source, target);
    }
    const bytes = bytesOf(tree);
    if (this.sizes.has(run.date)) this.sizes.set(run.date, this.sizes.get(run.date) + bytes);
    await this.remember(run);
    return bytes;
  }

  // Across filesystems: copy, compare the file list and sizes, then remove
  // the source. A copy that differs is removed and the source kept.
  async copyVerified(source, target) {
    await mkdir(this.partialDir, { recursive: true });
    const partial = join(this.partialDir, `${Date.now()}-${target.split("/").pop()}`);
    try {
      await cp(source, partial, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true, errorOnExist: true, force: false });
      if (!sameTree(await treeOf(source), await treeOf(partial))) throw new Error("the copy's file list or sizes differ from the run");
      await rename(partial, target);
    } catch (error) {
      await rm(partial, { recursive: true, force: true });
      throw error;
    }
    await rm(source, { recursive: true, force: true });
  }

  async remember(run) {
    if (!existsSync(this.indexFile)) await appendFile(this.indexFile, csvLine(INDEX));
    const row = { ...run, key: `${run.date}~${run.name}`, archived_at: new Date().toISOString() };
    await appendFile(this.indexFile, csvLine(INDEX.map((column) => row[column])));
  }

  // Brings the archive under `maxBytes`: compresses the oldest days, then,
  // only with `allowDelete`, deletes the oldest. Returns the steps taken.
  // Does nothing, and reads nothing, without a cap.
  async shrink({ maxBytes, allowDelete = false }) {
    const done = [];
    if (!maxBytes) return done;
    for (let guard = 0; guard < 10000; guard += 1) {
      const step = nextArchiveStep(await archiveDays(this.root, this.sizes), { maxBytes, allowDelete });
      if (!step) break;
      this.sizes.delete(step.date);
      try {
        if (step.kind === "compress") await compressDay(this.root, step.date, this.partialDir);
        else await deleteDay(this.root, step.date);
      } catch (error) {
        this.log(`could not ${step.kind} the archived runs of ${step.date}: ${error.message}`);
        break;
      }
      done.push(step);
    }
    return done;
  }

  // Unpacked compressed runs are a cache; every pass starts it afresh.
  clearCache() {
    return rm(this.cacheDir, { recursive: true, force: true });
  }

  // ---- reading ----------------------------------------------------------

  // The directory of an archived run that is not compressed, or was
  // unpacked; else null.
  locate(date, name) {
    for (const root of [this.root, this.cacheRoot]) {
      const path = join(root, date, name);
      if (existsSync(join(path, "run_summary.jsonl"))) return path;
    }
    return null;
  }

  compressed(date) {
    return existsSync(join(this.root, `${date}.tar.gz`));
  }

  // Unpacks one run of a compressed day. Its path, or null.
  open(date, name) {
    const found = this.locate(date, name);
    if (found || !this.compressed(date)) return Promise.resolve(found);
    const key = `${date}~${name}`;
    if (!this.opening.has(key)) {
      const work = mkdir(this.cacheRoot, { recursive: true })
        .then(() => tar(["-xzf", join(this.root, `${date}.tar.gz`), "-C", this.cacheRoot, "--", `${date}/${name}`]))
        .then(() => this.locate(date, name), () => null)
        .finally(() => this.opening.delete(key));
      this.opening.set(key, work);
    }
    return this.opening.get(key);
  }

  // The index, read again when the file changed.
  rows() {
    let stamp = "";
    try {
      const stat = statSync(this.indexFile);
      stamp = `${stat.size}:${stat.mtimeMs}`;
    } catch {
      return this.index;
    }
    if (stamp === this.index.stamp) return this.index;
    const rows = parseCsv(readFileSync(this.indexFile, "utf8"));
    const byRunId = new Map();
    for (const row of rows) {
      if (!byRunId.has(row.run_id)) byRunId.set(row.run_id, []);
      byRunId.get(row.run_id).push(row);
    }
    this.index = { stamp, byRunId, byKey: new Map(rows.map((row) => [row.key, row])) };
    return this.index;
  }

  // Every archived run that carries `runId`: an agent's nested `jaiph run`
  // can share it (RunsReader.keyForRunId picks one).
  runsFor(runId) {
    return this.rows().byRunId.get(runId) ?? [];
  }

  // What the index says of an archived run, for a compressed one.
  record(key) {
    return this.rows().byKey.get(key) ?? null;
  }
}
