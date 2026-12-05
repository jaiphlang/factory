// git as the factory runs it on its clone.

import { execFileSync } from "node:child_process";
import { rmSync, statSync } from "node:fs";
import { join } from "node:path";

// How long one git command in the clone may take before it is killed. The
// factory calls git synchronously, so a hung git (a stuck filesystem, a lock
// another process never lets go of) would otherwise freeze every tick, and
// the watchdog with them. FACTORY_GIT_TIMEOUT_MS changes it.
export const GIT_TIMEOUT_MS = Number(process.env.FACTORY_GIT_TIMEOUT_MS) > 0 ? Number(process.env.FACTORY_GIT_TIMEOUT_MS) : 10 * 60 * 1000;

// git as the factory runs it: killed past the timeout, never asking for
// credentials on a terminal, and taking no optional lock: a plain
// `git status` refreshes the index under index.lock, and a write that runs
// beside it fails on that lock.
export function runGit(args, options = {}) {
  const timeout = options.timeout ?? GIT_TIMEOUT_MS;
  const env = { ...(options.env ?? process.env), GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" };
  try {
    return execFileSync("git", args, { ...options, env, timeout, killSignal: "SIGKILL" });
  } catch (error) {
    if (timeout && (error.code === "ETIMEDOUT" || (error.signal === "SIGKILL" && !error.status))) {
      const command = args.find((arg) => !arg.startsWith("-") && !arg.includes("=")) ?? "";
      error.message = `git ${command} took longer than ${Math.round(timeout / 1000)} s and was stopped (FACTORY_GIT_TIMEOUT_MS)`;
      error.stderr = error.message;
    }
    throw error;
  }
}

// Removes the lock files a git that was killed mid-write leaves in `gitDir`
// (each later write would fail on them), when older than `olderThanMs`. The
// caller makes sure no git of its own or of a run is writing there. Returns
// the names it removed.
export function clearLocks(gitDir, branch, olderThanMs, now = Date.now()) {
  const names = ["index.lock", "HEAD.lock", ...(branch ? [`refs/heads/${branch}.lock`] : [])];
  const removed = [];
  for (const name of names) {
    const file = join(gitDir, name);
    try {
      if (now - statSync(file).mtimeMs < olderThanMs) continue;
      rmSync(file, { force: true });
      removed.push(name);
    } catch {
      // Not there: nothing to do.
    }
  }
  return removed;
}
