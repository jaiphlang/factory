// The check slots: at most policy.max_parallel_checks full checks run at
// once, across every agent run that shares the scratch directory (the agent
// container and the containers it replaced, or the host worker). A check
// that finds no free slot waits, with a note naming the holders.
//
// The counter is a directory, <scratch>/.check-slots:
//   limit             the number of slots, written by the control plane
//   lock/             a short mutex around every look-and-take
//   hold-<token>.json one per check that holds a slot
//   wait-<token>.json one per check that waits for one
// An entry is { token, issue, run, host, pid, start, since, beat }: `run` is
// the run's key in the journal, `start` the process's start time from /proc
// (so a reused pid is not taken for the holder), `beat` when it last wrote.
//
// A holder whose process is gone is released by the next look: on the same
// host by its pid and start time, from another container (another pid
// namespace) when it has not written for STALE_MS. Waiters take free slots
// oldest first.
//
// This file imports nothing but Node, because the workflows run it as a
// program wherever the check runs (flows/lib/tests.jh run_check):
//   node check-slots.mjs <slots dir> <issue> <artifacts dir> <command>
// It takes a slot, runs the command with bash, releases the slot and exits
// with the command's status. The command gets FACTORY_CHECK_CPUS, its share
// of the machine's CPUs (checkCpus), for its own parallelism.
//
// Only this full command takes a slot (I-0269). Affected tests
// (affected-tests.mjs) do not. I-0253's parallelism inside one full check,
// if it lands, belongs in the command passed here and must use
// FACTORY_CHECK_CPUS, so two full checks do not each take every CPU.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism, constants, hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

export const DEFAULT_CHECKS = 2;
// A holder or waiter writes its entry this often; one not written for
// STALE_MS on another host is gone.
export const BEAT_MS = 15_000;
export const STALE_MS = 60_000;
// How often a waiting check looks again.
export const POLL_MS = 2_000;
// The mutex is held for a few file operations; one older than this was left
// by a process killed inside them, and is broken. (Two checks breaking the
// same dead mutex in the same instant could both go on: a crash inside those
// milliseconds and that coincidence together are accepted.)
const LOCK_STALE_MS = 10_000;
const LOCK_RETRY_MS = 20;

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// The start time of process `pid` from /proc, or "" where there is none.
function processStart(pid) {
  try {
    return readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /s, "").split(" ")[19] ?? "";
  } catch {
    return "";
  }
}

function processAlive(pid, start) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code !== "EPERM") return false;
  }
  const now = processStart(pid);
  return !start || !now || now === start;
}

// The CPUs one check may use while `limit` checks run side by side.
export function checkCpus(limit, cpus = availableParallelism()) {
  return Math.max(1, Math.floor(cpus / Math.max(1, limit)));
}

// "waiting for a check slot: 2 of 2 in use by I-0001, I-0002"
export function waitNote(limit, holders) {
  const names = holders.map((entry) => entry.issue || "another run");
  return `waiting for a check slot: ${holders.length} of ${limit} in use${names.length ? ` by ${names.join(", ")}` : ""}`;
}

// The run key the factory reads the journal by ("2026-11-25~10-00-00-factory.jh"),
// from the run's artifacts directory (<runs>/<date>/<name>/artifacts).
export function runKey(artifactsDir) {
  if (!artifactsDir) return "";
  const run = dirname(artifactsDir);
  return `${basename(dirname(run))}~${basename(run)}`;
}

export class CheckSlots {
  // `host` and `alive` are this machine's name and its process check; tests
  // pass their own.
  constructor(dir, { host = hostname(), alive = processAlive } = {}) {
    this.dir = dir;
    this.host = host;
    this.alive = alive;
  }

  // Sets the number of slots; called by the control plane on every tick.
  setLimit(limit) {
    if (!Number.isInteger(limit) || limit < 1) limit = DEFAULT_CHECKS;
    if (this.limit() === limit && this.written) return;
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(join(this.dir, "limit.tmp"), `${limit}\n`);
    renameSync(join(this.dir, "limit.tmp"), join(this.dir, "limit"));
    this.written = true;
  }

  limit() {
    try {
      const limit = Number(readFileSync(join(this.dir, "limit"), "utf8").trim());
      return Number.isInteger(limit) && limit > 0 ? limit : DEFAULT_CHECKS;
    } catch {
      return DEFAULT_CHECKS;
    }
  }

  // A new entry for this process: `issue` and `run` name what it checks.
  entry(issue = "", run = "", now = Date.now()) {
    const token = `${process.pid}-${randomBytes(4).toString("hex")}`;
    return { token, issue, run, host: this.host, pid: process.pid, start: processStart(process.pid), since: now, beat: now };
  }

  isLive(entry, now) {
    if (entry.host === this.host) return this.alive(entry.pid, entry.start);
    return now - entry.beat < STALE_MS;
  }

  // Every entry on disk, { holders, waiters }, each oldest first.
  entries() {
    const found = { holders: [], waiters: [] };
    let names = [];
    try {
      names = readdirSync(this.dir);
    } catch {
      return found;
    }
    for (const name of names) {
      const kind = /^(hold|wait)-.+\.json$/.exec(name)?.[1];
      if (!kind) continue;
      try {
        const entry = JSON.parse(readFileSync(join(this.dir, name), "utf8"));
        (kind === "hold" ? found.holders : found.waiters).push({ ...entry, file: name });
      } catch {
        // Removed between the listing and the read, or still being written.
      }
    }
    const order = (a, b) => a.since - b.since || String(a.token).localeCompare(String(b.token));
    found.holders.sort(order);
    found.waiters.sort(order);
    return found;
  }

  // The live holders and waiters, and the limit, as of `now`.
  read(now = Date.now()) {
    const { holders, waiters } = this.entries();
    const live = (entry) => this.isLive(entry, now);
    return { limit: this.limit(), holders: holders.filter(live), waiters: waiters.filter(live) };
  }

  // The note of the check of run `run` while it waits, else "".
  waitNote(run, now = Date.now()) {
    if (!run) return "";
    const { limit, holders, waiters } = this.read(now);
    return waiters.some((entry) => entry.run === run) ? waitNote(limit, holders) : "";
  }

  // Runs `fn` holding the mutex.
  locked(fn) {
    mkdirSync(this.dir, { recursive: true });
    const lock = join(this.dir, "lock");
    for (;;) {
      try {
        mkdirSync(lock);
        break;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) rmSync(lock, { recursive: true, force: true });
      } catch {
        // Released meanwhile.
      }
      pause(LOCK_RETRY_MS);
    }
    try {
      return fn();
    } finally {
      rmSync(lock, { recursive: true, force: true });
    }
  }

  write(kind, entry) {
    const file = join(this.dir, `${kind}-${entry.token}.json`);
    writeFileSync(`${file}.tmp`, JSON.stringify(entry));
    renameSync(`${file}.tmp`, file);
  }

  remove(kind, entry) {
    rmSync(join(this.dir, `${kind}-${entry.token}.json`), { force: true });
  }

  // One look: releases the slots of holders that are gone, then takes a
  // slot for `me` when one is free for it (no older waiter comes first),
  // else records `me` as waiting. Returns { taken, note }.
  tryTake(me, now = Date.now()) {
    return this.locked(() => {
      const { holders, waiters } = this.entries();
      for (const entry of [...holders, ...waiters]) {
        if (entry.token !== me.token && !this.isLive(entry, now)) rmSync(join(this.dir, entry.file), { force: true });
      }
      const held = holders.filter((entry) => entry.token !== me.token && this.isLive(entry, now));
      const ahead = waiters.filter((entry) => entry.token !== me.token && this.isLive(entry, now) && (entry.since < me.since || (entry.since === me.since && entry.token < me.token)));
      const limit = this.limit();
      const beat = { ...me, beat: now };
      if (held.length + ahead.length < limit) {
        this.write("hold", beat);
        this.remove("wait", me);
        return { taken: true, note: "" };
      }
      this.write("wait", beat);
      return { taken: false, note: waitNote(limit, held) };
    });
  }

  // Writes `me`'s holder entry again, so other hosts see it is alive.
  beat(me, now = Date.now()) {
    this.write("hold", { ...me, beat: now });
  }

  release(me) {
    this.remove("hold", me);
    this.remove("wait", me);
  }

  // Waits for a slot, then runs `command` with bash in the current directory
  // and releases the slot. Resolves to the command's exit status. `print`
  // gets the wait note once, and a line when the slot is taken after a wait.
  async run(command, { issue = "", run = "", pollMs = POLL_MS, print = (line) => process.stdout.write(`${line}\n`) } = {}) {
    const me = this.entry(issue, run);
    let child = null;
    let stopped = null;
    const stop = (signal) => {
      stopped = signal;
      if (child) child.kill(signal);
      else this.release(me);
    };
    const signals = ["SIGTERM", "SIGINT", "SIGHUP"];
    for (const signal of signals) process.on(signal, stop);
    try {
      let told = false;
      for (;;) {
        if (stopped) return 128 + constants.signals[stopped];
        const { taken, note } = this.tryTake(me);
        if (taken) break;
        if (!told) print(note);
        told = true;
        await new Promise((done) => setTimeout(done, pollMs));
      }
      if (told) print(`took a check slot after ${Math.round((Date.now() - me.since) / 1000)} s`);
      const timer = setInterval(() => {
        try {
          this.beat(me);
        } catch {
          // A missed write is tried again at the next beat; the check goes on.
        }
      }, BEAT_MS);
      try {
        child = spawn("bash", ["-c", command], { stdio: "inherit", env: { ...process.env, FACTORY_CHECK_CPUS: String(checkCpus(this.limit())) } });
        return await new Promise((done) => {
          child.on("error", () => done(127));
          child.on("exit", (code, signal) => done(code ?? 128 + (constants.signals[signal] ?? 15)));
        });
      } finally {
        clearInterval(timer);
      }
    } finally {
      this.release(me);
      for (const signal of signals) process.off(signal, stop);
    }
  }
}

// As a program: node check-slots.mjs <slots dir> <issue> <artifacts dir> <command>
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [dir, issue, artifacts, command] = process.argv.slice(2);
  if (!dir || !command) {
    process.stderr.write("usage: check-slots.mjs <slots dir> <issue> <artifacts dir> <command>\n");
    process.exit(2);
  }
  process.exitCode = await new CheckSlots(dir).run(command, { issue, run: runKey(artifacts) });
}
