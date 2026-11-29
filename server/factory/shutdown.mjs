// The factory's own stop or restart kills the runs it started. A run that
// ended "terminated by signal SIGINT|SIGTERM" while that is going on was cut
// off, not failed. The in-process flag covers the stopping process; a marker
// file in the state directory covers the next process, which settles the runs.

import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const MARKER = "restarting.json";
const SIGNALLED = /terminated by signal (SIGINT|SIGTERM)\b/i;

export function writeShutdownMarker(factory) {
  const stateDir = factory.config.stateDir;
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, MARKER), `${JSON.stringify({ at: new Date().toISOString() })}\n`, { mode: 0o600 });
}

export function clearShutdownMarker(factory) {
  rmSync(join(factory.config.stateDir, MARKER), { force: true });
}

// A non-succeeded run the factory's own shutdown cut off: killed by SIGINT or
// SIGTERM, or cancelled, while this process is stopping or a restart marker exists.
export function cutOffByShutdown(factory, status, text) {
  if (status === "succeeded") return false;
  const dir = factory.config?.stateDir;
  if (!factory.shuttingDown && !(dir && existsSync(join(dir, MARKER)))) return false;
  return status === "cancelled" || SIGNALLED.test(text ?? "");
}
