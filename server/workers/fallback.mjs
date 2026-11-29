// The last workflows that loaded. Each worker records, per role, the clone
// commit whose workflows it last started or reloaded cleanly, in
// <state>/workflows.json. When the clone's workflows stop loading, the worker
// serves that commit's workflows directory from a read-only checkout under
// <state>/last-good/<commit>, and goes back to the clone once they load again.

import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function git(config, args, env) {
  try {
    return execFileSync("git", args, { cwd: config.cloneDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...(env ? { env } : {}) }).trim();
  } catch {
    return null;
  }
}

const recordFile = (config) => join(config.stateDir, "workflows.json");
const checkouts = (config) => join(config.stateDir, "last-good");

export function readLastGood(config) {
  try {
    return JSON.parse(readFileSync(recordFile(config), "utf8"));
  } catch {
    return {};
  }
}

// The tree of the workflows directory at `commit`, or "" when it has none.
export function flowsTree(config, commit = "HEAD") {
  return git(config, ["rev-parse", "--verify", "--quiet", `${commit}:${config.flowsRel}`]) ?? "";
}

// The clone's commit and its workflows' tree.
export function cloneFlows(config) {
  return { commit: git(config, ["rev-parse", "HEAD"]) ?? "", tree: flowsTree(config) };
}

// Records that `role` loaded the workflows of `commit`, when the files on
// disk are exactly that commit's (an edit not yet committed is not).
export function recordGood(config, role, commit) {
  if (!commit || git(config, ["diff", "--quiet", commit, "--", config.flowsRel]) === null) return;
  const record = readLastGood(config);
  if (record[role] === commit) return;
  record[role] = commit;
  writeFileSync(recordFile(config), `${JSON.stringify(record, null, 2)}\n`);
}

// Files become read-only; directories stay writable, so removing the state
// directory needs nothing special. Links are left alone.
function readOnly(path) {
  const stat = lstatSync(path);
  if (stat.isDirectory()) for (const name of readdirSync(path)) readOnly(join(path, name));
  else if (stat.isFile()) chmodSync(path, stat.mode & ~0o222);
}

// A read-only checkout of the workflows directory at `commit`; returns the
// directory that holds it (in place of the clone). Neither the clone's files,
// its index nor its HEAD are touched. Checkouts no role records are removed.
export function checkoutLastGood(config, commit) {
  const root = checkouts(config);
  const dir = join(root, commit);
  if (!existsSync(join(dir, config.flowsRel, "factory.jh"))) {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    const index = join(root, `.index-${commit}`);
    const done = git(config, ["--work-tree", dir, "checkout", commit, "--", config.flowsRel], { ...process.env, GIT_INDEX_FILE: index });
    rmSync(index, { force: true });
    if (done === null) {
      rmSync(dir, { recursive: true, force: true });
      throw new Error(`could not check out the workflows of ${commit.slice(0, 10)}`);
    }
    readOnly(dir);
  }
  const keep = new Set(Object.values(readLastGood(config)));
  for (const name of readdirSync(root)) if (name !== commit && !keep.has(name)) rmSync(join(root, name), { recursive: true, force: true });
  return dir;
}

// What a failed load printed, without the noise: the error lines, each once.
export function loadError(lines) {
  const unique = [...new Set(lines.map((line) => line.trim()).filter(Boolean))];
  const errors = unique.filter((line) => /\bE_[A-Z_]+\b|error/i.test(line));
  return (errors.length ? errors : unique).slice(-5).join("\n");
}

// Adds `since` (ISO) to each problem: when it was first seen. `seen` is kept
// by the caller; a problem that is gone is forgotten, and one that returns starts again.
export function stampProblems(problems, seen) {
  const keyOf = (problem) => `${problem.label}|${problem.kind}|${problem.error ?? ""}`;
  const stamped = problems.map((problem) => ({ ...problem, since: seen.get(keyOf(problem)) ?? new Date().toISOString() }));
  seen.clear();
  for (const problem of stamped) seen.set(keyOf(problem), problem.since);
  return stamped;
}

// Why each of `workers` does not serve the clone's workflows: on the last
// good ones, on the shipped ones, keeping its old defs, or down. One entry
// per such worker. `hung`: the notice for an agent container that is down
// while Docker does not answer. A worker that waits to start again says when.
export function workerProblems(workers, hung = "") {
  return workers.flatMap((worker) => {
    const about = { role: worker.role, label: worker.label };
    if (worker.fallback) return [{ ...about, kind: worker.fallback.shipped ? "shipped" : "fallback", ...worker.fallback }];
    if (worker.reloadFailed) return [{ ...about, kind: "reload", ...worker.reloadFailed }];
    if (worker.running || worker.restarting || !worker.error) return [];
    const wait = worker.retryMs || worker.backoffMs;
    const retry = wait ? { retry_at: new Date(worker.triedAt + wait).toISOString(), ...(worker.retryMs ? { reason: worker.reason } : {}) } : {};
    return [{ ...about, kind: "down", error: hung && worker.role === "agent" ? hung : worker.error, ...retry }];
  });
}
