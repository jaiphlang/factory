// Everything that writes to the factory's clone besides landing a patch:
// syncing with your branch, saving files edited in the UI, and reverting.
// Each is a host def run in the clone lane. Shipping to your checkout is in
// ship.mjs.

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { ActionError } from "../core/errors.mjs";
import { workflowPaths } from "../core/patch.mjs";
import { clip } from "../core/text.mjs";

// True when the clone's workflows differ between two commits. The agent
// worker is replaced for that (runs in flight finish on the old container),
// so anything else must not trigger it. When the commits are unknown,
// assume they do.
function flowsMoved(factory, from, to) {
  if (!from || !to) return true;
  const paths = factory.repo.tryGit(factory.config.cloneDir, "diff", "--name-only", from, to, "--", factory.config.flowsRel);
  return paths === null || paths !== "";
}

export function settleSync(factory, run, status, text) {
  const record = { at: new Date().toISOString(), ok: status === "succeeded", status: "", error: "", upstream: factory.repo.upstreamHead() };
  if (record.ok) record.status = String(run.result_text ?? "").split("|")[0];
  else record.error = clip(text, 1500) || `sync ${status}`;
  if (record.status === "conflict") {
    // Both sides changed the same lines: an agent resolves it in an issue.
    const [, ours, upstream, list] = String(run.result_text).split("|");
    const files = String(list ?? "").split(",").filter(Boolean);
    const issue = factory.openConflictIssue({ ours, upstream, files });
    record.ok = false;
    record.conflict = { issue: issue.id, files };
    record.error = `your ${factory.baseBranch} and the factory's commits change the same lines (${files.join(", ")}); ${issue.id} resolves it`;
  }
  factory.store.state.sync = record;
  factory.store.saveState();
  if (record.ok && record.status !== "in-sync" && record.status !== "ahead") {
    const [, head, , before] = String(run.result_text ?? "").split("|");
    if (flowsMoved(factory, before, head)) factory.flowsChanged = true;
  }
  factory.log(record.ok ? `synced with your ${factory.baseBranch}: ${record.status}` : `sync failed: ${record.error}`);
  if (record.ok) factory.refreshLanded?.();
}

export function settleSave(factory, entry, run, status, text) {
  const record = { at: new Date().toISOString(), status, error: "", commit: "", files: entry.files ?? [] };
  if (status === "succeeded") {
    try {
      record.commit = String(factory.parseResult(run).commit ?? "");
    } catch (error) {
      record.status = "failed";
      record.error = error.message;
    }
    if (workflowPaths(record.files, factory.config.flowsRel).length) factory.flowsChanged = true;
  } else {
    record.error = clip(text, 6000) || `save ${status}`;
  }
  rmSync(join(factory.config.handoffDir, entry.save_dir ?? "missing"), { recursive: true, force: true });
  factory.store.state.saves[entry.run_id] = record;
  factory.settingsSaved(entry, record.status === "succeeded");
  const ids = Object.keys(factory.store.state.saves);
  for (const id of ids.slice(0, Math.max(0, ids.length - 30))) delete factory.store.state.saves[id];
  factory.store.saveState();
  if (record.status === "succeeded") factory.refreshLanded?.();
}

export async function settleRevert(factory, entry, run, status, text) {
  const issue = factory.store.getIssue(entry.issue);
  if (!issue) return;
  if (status !== "succeeded") {
    factory.store.say(issue, "factory", "undo failed", clip(text, 2000) || `revert ${status}`);
    return;
  }
  try {
    issue.reverted_by = String(factory.parseResult(run).commit ?? "");
  } catch {
    issue.reverted_by = "unknown";
  }
  if (issue.type === "flows") factory.flowsChanged = true;
  factory.store.transition(issue, "reverted", "human", `reverted by ${issue.reverted_by.slice(0, 10)}`);
  factory.refreshLanded?.();
  await factory.releaseDependents(issue, "reverted");
}

// The runs that write to the clone, and shipping, which must not see it
// change halfway. The check also holds the lane, but it works in a scratch
// copy and only reads the clone.
export const CLONE_WRITERS = ["sync", "land", "revert", "save_files", "pull_into", "ship"];

// Hands edited files to the host def that validates and commits them.
// Returns the run to poll.
export async function saveFiles(factory, files, message, remove = []) {
  // A review only reads the clone, so a save need not wait for it (its patch
  // is replayed on the new commit); it waits for runs that write.
  if (factory.store.state.active.some((entry) => CLONE_WRITERS.includes(entry.def))) {
    throw new ActionError("the factory is writing to its clone right now; try again in a moment");
  }
  const name = `save-${Date.now()}`;
  const dir = join(factory.config.handoffDir, name);
  for (const file of files) {
    const target = join(dir, file.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, file.content);
  }
  if (remove.length) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "factory-delete.txt"), `${remove.join("\n")}\n`);
  }
  try {
    return await factory.dispatch("save_files", { source_dir: dir, message }, {
      by: "human", lane: true, save_dir: name, files: [...files.map((file) => file.path), ...remove],
    });
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

export async function retrySync(factory) {
  if (factory.laneBusy()) throw new ActionError("the factory is writing to its clone right now; try again in a moment");
  return factory.dispatch("sync", { upstream: factory.config.workspace, branch: factory.baseBranch }, { by: "human", lane: true });
}

// Undo a landed issue with a revert commit in the clone.
export async function undo(factory, id) {
  const issue = factory.store.getIssue(id);
  if (!issue) throw new ActionError(`no such issue: ${id}`);
  if (issue.state !== "done" || !issue.commit) throw new ActionError(`${id} has not landed, so there is nothing to undo`);
  if (factory.laneBusy()) throw new ActionError("the factory is writing to its clone right now; try again in a moment");
  return factory.dispatch("revert", { id: issue.id, commit: issue.commit }, { issue: issue.id, by: "human", lane: true });
}
