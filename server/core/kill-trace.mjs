// Trace lines for every place the factory signals a process. Node cannot
// report who sent a signal, so a receiver logs its own pid, parent and group
// (selfTrace) and the sender is found by matching its kill-trace line.
// No secrets: only pids, groups, signal names and a caller label.

import { execFileSync } from "node:child_process";

// The process group of `pid`, or "?" when it cannot be read.
export function groupOf(pid) {
  try {
    const text = execFileSync("ps", ["-o", "pgid=", "-p", String(Math.abs(pid))], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return /^\d+$/.test(text) ? text : "?";
  } catch {
    return "?";
  }
}

// This process, as the receiver of a signal.
export function selfTrace() {
  return `pid=${process.pid} ppid=${process.ppid} pgid=${groupOf(process.pid)}`;
}

// The line for `caller` sending `signal` to `target` (a negative pid is a group).
export function killLine(caller, target, signal) {
  return `kill-trace: ${caller} (${selfTrace()}) sends ${signal} to ${target < 0 ? "group" : "pid"} ${Math.abs(target)} (pgid=${target < 0 ? Math.abs(target) : groupOf(target)})`;
}

// Writes the line through `log`, and returns it.
export function traceKill(log, caller, target, signal) {
  const line = killLine(caller, target, signal);
  try {
    log(line);
  } catch {
    // Tracing never stops the signal.
  }
  return line;
}

// The line for a container stop, which signals the container's main process.
export function stopLine(caller, name) {
  return `kill-trace: ${caller} (${selfTrace()}) runs docker stop ${name} (SIGTERM to the container's main process)`;
}
