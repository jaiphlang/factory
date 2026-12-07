// What keeps the factory running through a crash or a hung tick.
//
// The factory process: an error nothing caught (an exception, a promise
// rejection nobody handled) stops it the way a signal would, then it exits
// with CRASH_EXIT. A tick that never ends asks for a restart
// (tick-guard.mjs). Both leave a note in the state directory; the next
// start reads it and says in Activity why it started again.
//
// The launcher: a factory that exits with an error is started again, after
// a pause that doubles with each crash that comes soon after a start
// (restartPlan). A factory that fails right at its first start is not: that
// is a setting to fix, and its error is on the terminal.

import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const CRASH_EXIT = 70;
// A factory that ran this long before it crashed was healthy: the next crash
// starts the count of quick crashes again.
export const HEALTHY_MS = 60_000;
// Quick crashes in a row before the launcher gives up.
export const MAX_QUICK_CRASHES = 5;
const FIRST_PAUSE_MS = 1000;
const MAX_PAUSE_MS = 60_000;
// How long a crashing factory may take to stop before it exits anyway.
const STOP_GRACE_MS = 15_000;

const noteFile = (stateDir) => join(stateDir, "crash.json");

// Why the factory is about to stop on its own, for the next start to tell.
export function writeCrashNote(stateDir, reason, at = new Date()) {
  try {
    writeFileSync(noteFile(stateDir), `${JSON.stringify({ at: at.toISOString(), reason: String(reason).slice(0, 2000) })}\n`);
  } catch {
    // The state directory is gone or full: the terminal still has the reason.
  }
}

// The note, once: it is removed as it is read. null when there is none.
export function takeCrashNote(stateDir) {
  try {
    const note = JSON.parse(readFileSync(noteFile(stateDir), "utf8"));
    rmSync(noteFile(stateDir), { force: true });
    return note && typeof note.reason === "string" ? note : null;
  } catch {
    rmSync(noteFile(stateDir), { force: true });
    return null;
  }
}

const firstLine = (error) => String(error?.message ?? error ?? "unknown error").split("\n")[0];

// Stops the factory and exits with CRASH_EXIT on an error nothing caught.
// A second error while it stops is only printed. Returns a function that
// removes the handlers.
export function installCrashHandler({ stateDir, stop, log = (line) => console.error(line), exit = (code) => process.exit(code), graceMs = STOP_GRACE_MS, target = process }) {
  let crashing = false;
  const handler = (kind) => (error) => {
    log(`jaiph-factory: ${kind}: ${error?.stack ?? firstLine(error)}`);
    if (crashing) return;
    crashing = true;
    writeCrashNote(stateDir, `a crash (${kind}): ${firstLine(error)}`);
    // Referenced on purpose. This timer is what exits when stop never
    // finishes. An unref'd one would let the process end first, with the
    // ordinary status, and the launcher would not start it again.
    const timer = setTimeout(() => exit(CRASH_EXIT), graceMs);
    Promise.resolve().then(stop).catch((stopError) => log(`jaiph-factory: stopping after the crash failed: ${firstLine(stopError)}`))
      .finally(() => {
        clearTimeout(timer);
        exit(CRASH_EXIT);
      });
  };
  const onException = handler("uncaught exception");
  const onRejection = handler("unhandled promise rejection");
  target.on("uncaughtException", onException);
  target.on("unhandledRejection", onRejection);
  return () => {
    target.off("uncaughtException", onException);
    target.off("unhandledRejection", onRejection);
  };
}

// What the launcher does when the factory exits on its own (not a stop it
// was asked for, not a restart): { restart: false } to exit with the same
// status, or { restart: true, pauseMs, quick } to start it again after
// pauseMs, where `quick` is the new count of quick crashes in a row.
// `ranMs`: how long that factory ran; `first`: it was the launcher's first
// start; `quick`: the quick crashes before this one.
export function restartPlan({ code, signal, ranMs, first, quick = 0 }) {
  if (code === 0 && !signal) return { restart: false };
  const healthy = ranMs >= HEALTHY_MS;
  if (!healthy && first) return { restart: false, reason: "it failed as it started" };
  const count = healthy ? 0 : quick + 1;
  if (count >= MAX_QUICK_CRASHES) return { restart: false, reason: `it crashed ${count} times in a row within a minute of starting` };
  return { restart: true, quick: count, pauseMs: Math.min(MAX_PAUSE_MS, FIRST_PAUSE_MS * 2 ** count) };
}
