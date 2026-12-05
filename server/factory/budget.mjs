// Time budgets. Each run of a stage with a budget_<stage>_minutes in the
// workflows' lib/agents.jh (agent-policy.mjs) may take that long, counted
// from its start, less any time the machine slept and any wait for a check
// slot. The agent is told its budget in the prompt. A run past it is
// cancelled through the worker, so jaiph's own prompt retry never sees it,
// and it is not retried: the issue waits for a person with the reason
// "over its N-minute budget". Partial work is kept where it exists: what a
// scratch clone named "<anything>-<issue id>" holds (the build's and the
// rewire's) is written as a patch into the run's artifacts before anything
// else can clear it. A build's or a rewire's partial work that is a patch the
// usual gates accept (well-formed, nothing the issue may not touch, within
// the size limit) is also stored as the issue's previous attempt, so Retry
// continues from it (stages.mjs). A scheduled run that calls an agent has the audit
// budget (budget_audit_minutes); past it, it is cancelled the same way and
// its schedule shows the failure. Integrate has budget_integrate_minutes
// for each check it may run: a batch of n that fails bisects, so it gets
// 1 + ceil(log2 n) of them. Past it, Integrate is cancelled and settles as a
// failure (integrate-settle.mjs): a lone patch waits for a person, a batch
// goes back to integrate each patch alone.
//
// A topic: the watchdog calls factory.overBudget for each run on every pass
// and factory.stopOverBudget with what it found (watchdog.mjs).

import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { PATCH_MAX_BYTES, inspectPatch } from "../core/patch.mjs";
import { budgetMinutes, stageOfRun } from "./agent-policy.mjs";
import { runKey } from "./run-dir.mjs";
import { forbiddenPaths, recordPatch } from "./patch-record.mjs";
import { STAGES, stageKey, stageLabel } from "./stages.mjs";

const short = (runId) => String(runId).slice(0, 8);

// The run's budget and how long it has worked, or null when it has none or
// is not over it. `worked` is in milliseconds.
export function overBudget(factory, entry, worked) {
  if (entry.cancelled_by) return null;
  const each = budgetMinutes(factory, entry);
  const checks = entry.batch?.length > 1 ? 1 + Math.ceil(Math.log2(entry.batch.length)) : 1;
  const minutes = each ? each * checks : each;
  if (!minutes || worked < minutes * 60000) return null;
  return { entry, minutes };
}

// The scratch clone's own git, with a private index (a lock a killed git
// process left stays alone). A clone made in the agent container borrows
// objects from /repo, which is the clone on this machine:
// GIT_ALTERNATE_OBJECT_DIRECTORIES points there.
function scratchGit(factory, dir) {
  const env = {
    ...process.env,
    GIT_INDEX_FILE: join(dir, ".git", "factory-budget-index"),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: join(factory.config.cloneDir, ".git", "objects"),
  };
  return (...args) => execFileSync("git", ["-C", dir, ...args], { env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
}

// The commit a scratch clone started from, or "": what it was cloned at.
// A replayed earlier attempt is committed on top of it, so the clone's head
// is not the base.
export function scratchBase(factory, dir) {
  const git = scratchGit(factory, dir);
  for (const find of [() => git("rev-parse", "--verify", "origin/HEAD^{commit}"), () => git("reflog", "--format=%H", "HEAD").trim().split("\n").at(-1)]) {
    try {
      const base = find().trim();
      if (/^[0-9a-f]{40,64}$/.test(base)) return base;
    } catch { /* try the next */ }
  }
  return "";
}

// `git diff` of the work in a scratch clone since `base` (its head when
// none), committed or not, as a patch, or "".
export function scratchDiff(factory, dir, base = "HEAD") {
  const git = scratchGit(factory, dir);
  try {
    git("read-tree", "HEAD");
    git("add", "-A");
    return git("diff", "--cached", "--binary", base);
  } catch {
    return "";
  }
}

// Stores `diff` (the work since `base`) as the issue's previous attempt when
// it passes the gates a built patch passes. Returns whether it did. The mail
// is written the way a build writes its patch, so git am replays it. `limit`
// is the size limit, a parameter for tests.
export async function storePartialPatch(factory, issue, runId, diff, base, limit = PATCH_MAX_BYTES) {
  if (!base || !diff.trim() || Buffer.byteLength(diff) > limit) return false;
  try {
    const message = `${issue.title}\n\nBuilt by jaiph-factory task ${issue.id}.`;
    const { text: mail } = factory.repo.squashDiffs(base, [diff], { message });
    const text = await factory.authoredPatch(issue, mail, "built", base);
    const facts = inspectPatch(text);
    const bytes = Buffer.byteLength(text);
    if (bytes > limit || facts.malformed || facts.paths.length === 0 || forbiddenPaths(factory, issue, facts).length > 0) return false;
    await recordPatch(factory, issue, text, facts, { stage: "partial", base_sha: base, check: "", run_id: runId, bytes });
    return true;
  } catch {
    return false;
  }
}

// Writes the partial work of `issue`'s scratch clones into the run's
// artifacts, and stores a build's or rewire's as the issue's previous
// attempt. Returns { kept: the artifact names written, stored }.
export async function keepPartialWork(factory, entry, issue, { limit, works = null } = {}) {
  const result = { kept: [], stored: false };
  if (!issue?.id) return result;
  const found = works ?? hostPartialWork(factory, issue);
  if (!found.length) return result;
  const key = runKey(factory, entry.run_id, entry);
  const path = key ? factory.runs.resolve(key) : null;
  if (!path) return result;
  for (const { name, base, diff } of found) {
    if (!/^[A-Za-z0-9._-]+$/.test(name) || !diff.trim()) continue;
    const artifact = `partial-${name}.patch`;
    mkdirSync(join(path, "artifacts"), { recursive: true });
    writeFileSync(join(path, "artifacts", artifact), diff);
    result.kept.push(artifact);
    if (stageKey(entry.stage) === "build" && name === `${entry.def === "rewire" ? "flows" : "build"}-${issue.id}`) result.stored = await storePartialPatch(factory, issue, entry.run_id, diff, base, limit);
  }
  return result;
}

// The partial work in this machine's scratch directory: host isolation, and
// a worker whose connector does not make it (connector.mjs partialWork).
function hostPartialWork(factory, issue) {
  const root = factory.config.scratchDir;
  if (!root) return [];
  let names = [];
  try {
    names = readdirSync(root).filter((name) => name.endsWith(`-${issue.id}`));
  } catch {
    return [];
  }
  const found = [];
  for (const name of names) {
    const dir = join(root, name);
    try {
      if (!statSync(join(dir, ".git")).isDirectory()) continue;
    } catch {
      continue;
    }
    const base = scratchBase(factory, dir);
    found.push({ name, base, diff: scratchDiff(factory, dir, base || "HEAD") });
  }
  return found;
}

// One line in Activity. The issue's own note is its needs-attention reason.
async function tell(factory, issue, text) {
  await factory.store.logDispatch({ at: new Date().toISOString(), kind: "watchdog", issue: issue?.id ?? "", by: "watchdog", note: text });
  factory.log(`budget: ${issue ? `${issue.id}: ` : ""}${text}`);
}

// Cancels each run over its budget. A stage run's issue waits for a person
// (needs attention), its run marked cancelled; nothing puts it back in line.
export async function stopOverBudget(factory, found) {
  for (const { entry, minutes } of found) {
    if (!factory.store.state.active.some((item) => item.run_id === entry.run_id) || entry.cancelled_by) continue;
    await factory.markCancelled(entry, { caller: "budget", reason: `over its ${minutes}-minute budget` });
    const name = `${entry.def} run ${short(entry.run_id)}`;
    try {
      await factory.workers.byRun(entry).cancel(entry.run_id);
    } catch (error) {
      factory.log(`budget: could not cancel ${name}: ${error.message}`);
    }
    if (entry.batch) {
      // Integrate settles its members itself, once the cancelled run ends.
      await tell(factory, null, `The ${name} ran over its ${minutes}-minute budget, so the factory stopped it.`);
      continue;
    }
    const issue = entry.issue ? factory.store.getIssue(entry.issue) : null;
    const stage = stageKey(entry.stage);
    if (!issue || !STAGES[stage] || issue.state !== STAGES[stage].during) {
      // A scheduled run: settling reads the cancelled run as a failure of its schedule.
      await tell(factory, null, `The ${name} ran over its ${minutes}-minute budget, so the factory stopped it.`);
      continue;
    }
    // A container's scratch clones are read where they are, through its connector.
    const works = await factory.workers?.byRun?.(entry)?.connector?.partialWork?.(issue.id).catch((error) => {
      factory.log(`budget: the partial work of ${issue.id} could not be read: ${error.message}`);
      return [];
    }) ?? null;
    const { kept, stored } = await keepPartialWork(factory, entry, issue, { works });
    await factory.store.removeActive(entry.run_id);
    await factory.workers?.releaseRun?.(entry.run_id);
    const record = issue.runs.find((item) => item.run_id === entry.run_id);
    if (record) record.status = "cancelled";
    const label = stageLabel(stage);
    const partial = kept.length
      ? ` Its partial work is kept in the run's artifacts: ${kept.join(", ")} (run ${short(entry.run_id)}).`
      : " It left no partial work to keep.";
    await factory.needsAttention(issue, STAGES[stage].from,
      `The ${label} ran over its ${minutes}-minute budget, so the factory stopped it and did not retry.${partial} ${stored ? `Retry to continue the ${label} from its partial work` : `Retry to run the ${label} again`}, add a note, or reject the issue. The budget is budget_${stageOfRun(factory, entry)}_minutes in the workflows' lib/agents.jh.`,
      `${label} over its ${minutes}-minute budget`);
    await tell(factory, issue, `The ${name} ran over its ${minutes}-minute budget, so the factory stopped it; the issue waits for you.`);
  }
}

// An Integrate the budget stopped, once its run ended (integrate-settle.mjs):
// a lone patch waits for a person, a batch goes back with each patch alone
// until the next landing. `members` are those still merging.
export async function integrateOverBudget(factory, members, what, why = "over its budget") {
  if (members.length === 1) {
    await factory.needsAttention(members[0], "approved", `Integrate ran ${why}, so the factory stopped it and did not retry. Retry to integrate it again, or reject it. The budget is budget_integrate_minutes in the workflows' lib/agents.jh.`, "integrate over its budget");
    return;
  }
  factory.batchOff = factory.repo.head();
  for (const issue of members) await factory.store.transition(issue, "approved", "factory", `integrating ${what} ran ${why}; each patch integrates alone until the next landing`);
  await factory.store.logDispatch({ at: new Date().toISOString(), kind: "integrate", by: "factory", note: `integrating ${what} ran ${why}, so the factory stopped it; each patch integrates alone until the next landing` });
}
