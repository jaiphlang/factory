// A signal sent by a test helper, with its kill-trace line on stderr, so a
// stray SIGTERM seen elsewhere can be matched to the test that sent it
// (docs/operations.md, "A SIGTERM nobody sent").

import { traceKill } from "../server/core/kill-trace.mjs";

// Signals `target` (a negative pid is a process group). Returns false when
// it is already gone.
export function tracedKill(caller, target, signal, log = (line) => process.stderr.write(`${line}\n`)) {
  traceKill(log, caller, target, signal);
  try {
    process.kill(target, signal);
    return true;
  } catch {
    return false;
  }
}
