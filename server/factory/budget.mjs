// Time budgets. Each run of a stage with a budget_<stage>_minutes in the
// workflows' lib/agents.jh (agent-policy.mjs) may take that long, counted
// from its start, less any time the machine slept and any wait for a check
// slot. The agent is told its budget in the prompt. A run past it is
// cancelled through the worker, so jaiph's own prompt retry never sees it,
// and it is not retried: the issue waits for a person with the reason
// "over its N-minute budget". Partial work is kept where it exists: what a
// scratch clone named "<anything>-<issue id>" holds (the build's and the
// rewire's) is written as a patch into the run's artifacts before anything
// else can clear it. A scheduled run that calls an agent has the audit
// budget (budget_audit_minutes); past it, it is cancelled the same way and
// its schedule shows the failure. A batch check is left to its own limits.
//
// A topic: the watchdog calls factory.overBudget for each run on every pass
// and factory.stopOverBudget with what it found (watchdog.mjs).

import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { budgetMinutes, stageOfRun } from "./agent-policy.mjs";
import { runKey } from "./run-dir.mjs";
import { STAGES, stageKey, stageLabel } from "./stages.mjs";

const short = (runId) => String(runId).slice(0, 8);

// The run's budget and how long it has worked, or null when it has none or
// is not over it. `worked` is in milliseconds.
export function overBudget(factory, entry, worked) {
  if (entry.batch || entry.cancelled_by) return null;
  const minutes = budgetMinutes(factory, entry);
  if (!minutes || worked < minutes * 60000) return null;
  return { entry, minutes };
}

// `git diff` of the uncommitted work in a scratch clone, as a patch, or "".
// A clone made in the agent container borrows objects from /repo, which is
// the clone on this machine: GIT_ALTERNATE_OBJECT_DIRECTORIES points there.
// A private index leaves a lock a killed git process left alone.
export function scratchDiff(factory, dir) {
  const index = join(dir, ".git", "factory-budget-index");
  const env = {
    ...process.env,
    GIT_INDEX_FILE: index,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: join(factory.config.cloneDir, ".git", "objects"),
  };
  const git = (...args) => execFileSync("git", ["-C", dir, ...args], { env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  try {
    git("read-tree", "HEAD");
    git("add", "-A");
    return git("diff", "--cached", "--binary", "HEAD");
  } catch {
    return "";
  }
}

// Writes the partial work of `issueId`'s scratch clones into the run's
// artifacts. Returns the artifact names written.
export function keepPartialWork(factory, entry, issueId) {
  const root = factory.config.scratchDir;
  if (!root || !issueId) return [];
  let names = [];
  try {
    names = readdirSync(root).filter((name) => name.endsWith(`-${issueId}`));
  } catch {
    return [];
  }
  const key = runKey(factory, entry.run_id, entry);
  const path = key ? factory.runs.resolve(key) : null;
  if (!path) return [];
  const kept = [];
  for (const name of names) {
    const dir = join(root, name);
    try {
      if (!statSync(join(dir, ".git")).isDirectory()) continue;
    } catch {
      continue;
    }
    const diff = scratchDiff(factory, dir);
    if (!diff.trim()) continue;
    const artifact = `partial-${name}.patch`;
    mkdirSync(join(path, "artifacts"), { recursive: true });
    writeFileSync(join(path, "artifacts", artifact), diff);
    kept.push(artifact);
  }
  return kept;
}

// One line in Activity. The issue's own note is its needs-attention reason.
function tell(factory, issue, text) {
  factory.store.logDispatch({ at: new Date().toISOString(), kind: "watchdog", issue: issue?.id ?? "", by: "watchdog", note: text });
  factory.log(`budget: ${issue ? `${issue.id}: ` : ""}${text}`);
}

// Cancels each run over its budget. A stage run's issue waits for a person
// (needs attention), its run marked cancelled; nothing puts it back in line.
export async function stopOverBudget(factory, found) {
  for (const { entry, minutes } of found) {
    if (!factory.store.state.active.some((item) => item.run_id === entry.run_id) || entry.cancelled_by) continue;
    entry.cancelled_by = "budget";
    factory.store.saveState();
    const name = `${entry.def} run ${short(entry.run_id)}`;
    try {
      await factory.workers.byRun(entry).cancel(entry.run_id);
    } catch (error) {
      factory.log(`budget: could not cancel ${name}: ${error.message}`);
    }
    const issue = entry.issue ? factory.store.getIssue(entry.issue) : null;
    const stage = stageKey(entry.stage);
    if (!issue || !STAGES[stage] || issue.state !== STAGES[stage].during) {
      // A scheduled run: settling reads the cancelled run as a failure of its schedule.
      tell(factory, null, `The ${name} ran over its ${minutes}-minute budget, so the factory stopped it.`);
      continue;
    }
    const kept = keepPartialWork(factory, entry, issue.id);
    factory.store.removeActive(entry.run_id);
    const record = issue.runs.find((item) => item.run_id === entry.run_id);
    if (record) record.status = "cancelled";
    const label = stageLabel(stage);
    const partial = kept.length
      ? ` Its partial work is kept in the run's artifacts: ${kept.join(", ")} (run ${short(entry.run_id)}).`
      : " It left no partial work to keep.";
    factory.needsAttention(issue, STAGES[stage].from,
      `The ${label} ran over its ${minutes}-minute budget, so the factory stopped it and did not retry.${partial} Retry to run the ${label} again, add a note, or reject the issue. The budget is budget_${stageOfRun(factory, entry)}_minutes in the workflows' lib/agents.jh.`,
      `${label} over its ${minutes}-minute budget`);
    tell(factory, issue, `The ${name} ran over its ${minutes}-minute budget, so the factory stopped it; the issue waits for you.`);
  }
}
