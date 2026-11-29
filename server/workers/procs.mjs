// Process helpers for the workers: liveness, a traced signal, descendants.

import { execFileSync } from "node:child_process";

import { traceKill } from "../core/kill-trace.mjs";

export function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Signals `pid` and logs a kill-trace line through `log` first.
export function signal(pid, sig, log = () => {}, caller = "worker") {
  if (!pid || pid === 1 || pid === process.pid) return;
  try {
    traceKill(log, caller, pid, sig);
    process.kill(pid, sig);
  } catch {
    // Already gone.
  }
}

export function descendants(root) {
  let text = "";
  try {
    text = execFileSync("ps", ["-eo", "pid=,ppid="], { encoding: "utf8" });
  } catch {
    return [];
  }
  const kids = new Map();
  for (const line of text.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    if (!kids.has(ppid)) kids.set(ppid, []);
    kids.get(ppid).push(pid);
  }
  const out = [];
  const walk = (pid) => {
    for (const kid of kids.get(pid) ?? []) {
      out.push(kid);
      walk(kid);
    }
  };
  walk(root);
  return out;
}
