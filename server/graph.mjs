// Execution-flow graphs. `jaiph graph` validates a file and prints a Mermaid
// flowchart without running anything; the UI renders it and paints run
// status on top.

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";

const cache = new Map();

function run(command, args, cwd) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { cwd, timeout: 20000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error((stderr || error.message).trim().slice(0, 2000)));
      else resolve(stdout);
    });
  });
}

// Finds the source of a run by its journal's `source` basename, or a file by
// its path under .jaiph. Everything is read from the factory's clone.
export function resolveSource(config, source) {
  const value = String(source ?? "");
  if (/^\.jaiph\/[\w./-]+\.jh$/.test(value) && !value.includes("..")) {
    const direct = join(config.cloneDir, value);
    return existsSync(direct) ? direct : null;
  }
  const name = basename(value);
  if (!/^[\w.-]+\.jh$/.test(name)) return null;
  const candidates = [join(config.flowsDir, name), join(config.cloneDir, ".jaiph", name), join(config.cloneDir, name)];
  return candidates.find((path) => existsSync(path)) ?? null;
}

// Older jaiph releases draw graphs without the depth option.
let depthSupported = true;

export async function graphOf(config, { file, def, depth = "2", head = "" }) {
  if (!/^[A-Za-z_][\w]*$/.test(def)) throw new Error(`invalid def name: ${def}`);
  if (!/^(\d{1,2}|all)$/.test(String(depth))) throw new Error(`invalid depth: ${depth}`);
  // Files change when a commit lands in the clone, so its head is in the key.
  const key = `${file}|${head}|${def}|${depth}`;
  if (cache.has(key)) return cache.get(key);
  const [command, ...prefix] = config.jaiph;
  const draw = (extra) => run(command, [...prefix, "graph", "--def", def, ...extra, file], config.cloneDir);
  let mermaid;
  try {
    mermaid = await draw(depthSupported ? ["-d", String(depth)] : []);
  } catch (error) {
    if (!depthSupported || !/^Usage:/.test(error.message)) throw error;
    depthSupported = false;
    mermaid = await draw([]);
  }
  const result = { mermaid, depth: depthSupported };
  if (cache.size > 100) cache.clear();
  cache.set(key, result);
  return result;
}
