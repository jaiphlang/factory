// Everything that writes to the factory's clone besides landing a patch:
// syncing with your branch, saving files edited in the UI, reverting, and
// fast-forwarding your checkout. Each is a host def run in the clone lane.

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { ActionError } from "../core/errors.mjs";
import { clip } from "../core/text.mjs";

export function settleSync(factory, run, status, text) {
  const record = { at: new Date().toISOString(), ok: status === "succeeded", status: "", error: "", upstream: factory.repo.upstreamHead() };
  if (record.ok) record.status = String(run.result_text ?? "").split("|")[0];
  else record.error = clip(text, 1500) || `sync ${status}`;
  factory.store.state.sync = record;
  factory.store.saveState();
  if (record.ok && record.status !== "in-sync" && record.status !== "ahead") factory.flowsChanged = true;
  factory.log(record.ok ? `synced with your ${factory.baseBranch}: ${record.status}` : `sync failed: ${record.error}`);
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
    factory.flowsChanged = true;
  } else {
    record.error = clip(text, 6000) || `save ${status}`;
  }
  rmSync(join(factory.config.handoffDir, entry.save_dir ?? "missing"), { recursive: true, force: true });
  factory.store.state.saves[entry.run_id] = record;
  const ids = Object.keys(factory.store.state.saves);
  for (const id of ids.slice(0, Math.max(0, ids.length - 30))) delete factory.store.state.saves[id];
  factory.store.saveState();
}

export function settleRevert(factory, entry, run, status, text) {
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
}

// Hands edited files to the host def that validates and commits them.
// Returns the run to poll.
export async function saveFiles(factory, files, message, remove = []) {
  if (factory.laneBusy()) throw new ActionError("the factory is writing to its clone right now; try again in a moment");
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

export async function pullIntoWorkspace(factory) {
  if (factory.laneBusy()) throw new ActionError("the factory is writing to its clone right now; try again in a moment");
  return factory.dispatch("pull_into", { target: factory.config.workspace, branch: factory.baseBranch }, { by: "human", lane: true });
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
