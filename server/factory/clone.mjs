// Everything that writes to the factory's clone besides Integrate's
// landing: syncing with your branch, undoing a landed issue, and saving
// files edited in the UI. Shipping to your checkout is in ship.mjs.
//
// Sync and undo rewrite history the way Integrate lands: their defs work in
// a scratch copy of the clone (read-only to agents in Docker isolation) and
// publish the rewritten commits as a bundle artifact. Settling checks the
// clone is still at the commit they started from, fetches the bundle,
// checks it holds what the result says, and moves the clone (applyRewrite).
// When the move changes the workflows, validate_landed validates them first
// and rolls the clone back when they would not load. Then each landed
// issue's stored commit follows the `rewritten` map.

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { ActionError } from "../core/errors.mjs";
import { PATCH_MAX_BYTES, PATCH_SHOW_LIMIT, inspectPatch, patchFileSizes, workflowPaths } from "../core/patch.mjs";
import { clip } from "../core/text.mjs";
import { CLOSED_STATES } from "./intake.mjs";
import { runKey } from "./run-dir.mjs";
import { recordSync } from "./sync-record.mjs";

const SHA = /^[0-9a-f]{40,64}$/;
const ARTIFACT = /^[A-Za-z0-9._-]+$/;

// True when the clone's workflows differ between two commits. The agent
// worker is replaced for that (runs in flight finish on the old container),
// so anything else must not trigger it. When the commits are unknown,
// assume they do.
function flowsMoved(factory, from, to) {
  if (!from || !to) return true;
  const paths = factory.repo.tryGit(factory.config.cloneDir, "diff", "--name-only", from, to, "--", factory.config.flowsRel);
  return paths === null || paths !== "";
}

const git = (factory, ...args) => factory.repo.git(factory.config.cloneDir, ...args);
const ancestor = (factory, one, other) => factory.repo.tryGit(factory.config.cloneDir, "merge-base", "--is-ancestor", one, other) !== null;
const list = (text) => String(text ?? "").split("\n").filter(Boolean);

// Moves the clone from `base` to `head`, a rewrite of its history onto
// `onto`. `expected` are the commits the rewrite replayed, and `rewritten`
// must map each of them to a commit on `head`. The new commits come in the
// run's `bundle` artifact; with no bundle, `head` must already be in the
// clone (a fast-forward to your main, or a drop of the last commit).
// Returns { moved: true } when the clone is no longer at `base`, else
// { moved: false }. Throws when the result cannot be trusted.
export function applyRewrite(factory, run, { base, onto, head, bundle, rewritten, expected }) {
  if (!SHA.test(String(head))) throw new Error(`the result names no commit as its head (${clip(String(head), 60) || "nothing"})`);
  if (!rewritten || typeof rewritten !== "object" || Array.isArray(rewritten)) throw new Error("the result's rewritten is not a map of old to new commits");
  if (factory.repo.head() !== base) return { moved: true };
  if (git(factory, "status", "--porcelain", "--untracked-files=no") !== "") throw new Error("the factory's clone has uncommitted changes");
  if (bundle) {
    if (!ARTIFACT.test(String(bundle))) throw new Error(`the bundle's name is not a plain file name: ${clip(String(bundle), 80)}`);
    const found = factory.runs.artifactFile(runKey(factory, run.run_id, run), String(bundle));
    if (!found) throw new Error(`the run finished without writing its ${bundle} artifact`);
    git(factory, "bundle", "verify", "--quiet", found.file);
    git(factory, "fetch", "--quiet", "--no-tags", found.file, "refs/heads/rewritten");
    if (git(factory, "rev-parse", "FETCH_HEAD") !== head) throw new Error("the bundle's commit is not the head the result names");
  } else if (factory.repo.tryGit(factory.config.cloneDir, "cat-file", "-e", `${head}^{commit}`) === null) {
    throw new Error(`the clone does not have ${head.slice(0, 12)} and the run published no bundle`);
  }
  if (!ancestor(factory, onto, head)) throw new Error(`the new head is not on ${onto.slice(0, 12)}`);
  if (list(git(factory, "rev-list", "--merges", `${onto}..${head}`)).length) throw new Error("the new history is not linear");
  const keys = Object.keys(rewritten).sort();
  if (keys.join(" ") !== [...expected].sort().join(" ")) throw new Error("the rewritten commits are not the commits that had to be replayed");
  for (const [old, now] of Object.entries(rewritten)) {
    if (!SHA.test(String(now)) || !ancestor(factory, now, head)) throw new Error(`${old.slice(0, 12)} is rewritten to a commit that is not on the new head`);
  }
  git(factory, "reset", "--quiet", "--hard", head);
  return { moved: false };
}

// Each landed issue's stored commit follows the rewrite.
async function followRewrite(factory, rewritten) {
  for (const issue of factory.store.listIssues()) {
    const now = issue.commit && rewritten[issue.commit];
    if (!now || now === issue.commit) continue;
    await factory.store.update(issue, (draft) => Object.assign(draft, { commit: now }));
  }
}

// Starts validate_landed after a rewrite that changed the workflows, or
// returns false when the workflows did not change (or cannot be validated).
// When validate_landed cannot start, the clone goes back and this throws.
async function validateRewrite(factory, link) {
  if (!flowsMoved(factory, link.base_sha, link.head) || !factory.serves("validate_landed")) return false;
  try {
    await factory.dispatch("validate_landed", { id: link.issue || "sync", base_sha: link.base_sha }, { by: "factory", lane: true, ...link });
  } catch (error) {
    git(factory, "reset", "--quiet", "--hard", link.base_sha);
    throw new Error(`the workflows it changes could not be validated, so the clone went back: ${error.message}`);
  }
  return true;
}

// ---- sync -------------------------------------------------------------------

// Takes your branch: fetches it into the clone, then the sync def rebases
// or fast-forwards in a scratch copy. `feedback` reaches the agent that
// resolves a conflict. Sync runs where agents run, because recover may call
// one. With the agent worker down, or serving only the shipped workflows,
// it runs on the host worker: a fast-forward or a clean rebase needs no
// agent, and that is how a fix for workflows that do not load comes in.
export async function startSync(factory, { by = "factory", feedback = "" } = {}) {
  // Your branch, as refs/factory/upstream (never HEAD), for the scratch copy.
  git(factory, "fetch", "--quiet", "--no-tags", factory.config.workspace, `+refs/heads/${factory.baseBranch}:refs/factory/upstream`);
  const upstream = git(factory, "rev-parse", "refs/factory/upstream");
  const base = factory.repo.head();
  const onHost = factory.workers.up?.("agent") === false;
  const link = { by, lane: true, base_sha: base, upstream, ...(onHost ? { role: "host" } : {}) };
  return factory.dispatch("sync", { upstream, branch: factory.baseBranch, feedback }, link, onHost ? factory.workers.host : null);
}

// The sync took your commits and the clone is at its result: landed issues
// follow the rewrite.
async function finishSync(factory, { upstream, result_status: status, summary, base_sha: base, head, rewritten = {} }) {
  await followRewrite(factory, rewritten);
  if (flowsMoved(factory, base, head)) factory.flowsChanged = true;
  await recordSync(factory, { ok: true, status, summary, upstream });
  factory.refreshLanded?.();
  await factory.noteConflicts?.();
}

export async function settleSync(factory, entry, run, status, text) {
  const upstream = entry.upstream || factory.repo.upstreamHead();
  if (status !== "succeeded") return recordSync(factory, { status: "failed", error: clip(text, 1500) || `sync ${status}`, upstream });
  let result;
  try {
    result = factory.parseResult(run);
  } catch (error) {
    return recordSync(factory, { status: "failed", error: error.message, upstream });
  }
  const kind = String(result.status ?? "");
  const summary = clip(String(result.summary ?? ""), 3000);
  if (kind === "in-sync") return recordSync(factory, { ok: true, status: kind, summary, upstream });
  if (kind === "unresolved") {
    const error = summary || `a commit of the factory conflicts with your ${factory.baseBranch}, and the conflict could not be resolved`;
    return recordSync(factory, { status: kind, error, summary, upstream });
  }
  if (!["fast-forwarded", "rebased"].includes(kind)) return recordSync(factory, { status: "failed", error: `the sync returned an unknown status: ${clip(kind, 60) || "none"}`, upstream });
  const base = entry.base_sha;
  const head = String(result.head ?? "");
  const rewritten = result.rewritten ?? {};
  let applied;
  try {
    // A plain fast-forward has no unshipped commit; one that drops commits
    // your branch has as equivalent patches maps each to its equivalent.
    const expected = list(git(factory, "rev-list", "--no-merges", `${upstream}..${base}`));
    if (kind === "fast-forwarded" && head !== upstream) throw new Error("a fast-forward must end at your commit");
    applied = applyRewrite(factory, run, { base, onto: upstream, head, bundle: kind === "rebased" ? result.bundle : "", rewritten, expected });
  } catch (error) {
    return recordSync(factory, { status: "failed", error: `the sync's result could not be applied: ${error.message}`, upstream });
  }
  if (applied.moved) {
    // Nothing writes the clone while a sync holds the lane; if it moved
    // anyway, the next tick syncs again.
    factory.store.state.sync = null;
    await factory.store.saveState();
    factory.log("the clone moved while it synced; syncing again");
    return;
  }
  const link = { validates: "sync", base_sha: base, head, upstream, rewritten, result_status: kind, summary };
  // Your commits alone are yours; a rebase combines them with the factory's.
  try {
    if (kind === "rebased" && await validateRewrite(factory, link)) return;
  } catch (error) {
    return recordSync(factory, { status: "failed", error: error.message, upstream });
  }
  await finishSync(factory, link);
}

// Sync again now, with a note for the agent that resolves a conflict.
export async function retrySync(factory, feedback = "", by = "human") {
  if (factory.laneBusy()) throw new ActionError("the factory is writing to its clone right now; try again in a moment");
  return startSync(factory, { by, feedback: String(feedback ?? "").trim() });
}

// ---- undo -------------------------------------------------------------------

// The open "Undo I-x" issue of `id`, if any.
export function undoIssueOf(factory, id) {
  return factory.store.listIssues().find((other) => other.undoes === id && !CLOSED_STATES.includes(other.state)) ?? null;
}

// Undo a landed issue: an unshipped commit is dropped from the clone, a
// shipped one comes out through an "Undo I-x" issue.
export async function undo(factory, id, by = "human") {
  const issue = factory.store.getIssue(id);
  if (!issue) throw new ActionError(`no such issue: ${id}`);
  if (issue.state !== "done" || !issue.commit) throw new ActionError(`${id} has not landed, so there is nothing to undo`);
  const open = undoIssueOf(factory, id);
  if (open) throw new ActionError(`${open.id} already undoes ${id}`);
  if (factory.laneBusy()) throw new ActionError("the factory is writing to its clone right now; try again in a moment");
  // Your branch has it: shipped, so it cannot be rewritten.
  const shipped = factory.repo.tryGit(factory.config.workspace, "merge-base", "--is-ancestor", issue.commit, `refs/heads/${factory.baseBranch}`) !== null;
  return factory.dispatch("undo", { id: issue.id, commit: issue.commit, shipped: shipped ? "true" : "false" }, {
    issue: issue.id, by, lane: true, base_sha: factory.repo.head(), shipped,
  });
}

async function finishUndo(factory, issue, { base_sha: base, head, rewritten = {}, by = "human" }) {
  await followRewrite(factory, rewritten);
  if (flowsMoved(factory, base, head)) factory.flowsChanged = true;
  await factory.store.update(issue, (draft, op) => {
    draft.reverted_by = "";
    op.transition("reverted", by, `undone: ${draft.commit.slice(0, 10)} was dropped from the factory's clone before it shipped`);
  });
  factory.refreshLanded?.();
  await factory.noteConflicts?.();
  await factory.releaseDependents(issue, "reverted");
}

// The inverse patch becomes a submitted-patch issue "Undo I-x": high
// priority, straight to the agent review, then Integrate like any patch.
async function fileUndoIssue(factory, issue, entry, run, result) {
  const name = String(result.patch || "undo.patch");
  if (!ARTIFACT.test(name)) throw new Error(`the patch's name is not a plain file name: ${clip(name, 80)}`);
  const key = runKey(factory, run.run_id, run);
  const found = key ? factory.runs.artifactFile(key, name) : null;
  if (!found) throw new Error(`the run finished without writing its ${name} artifact`);
  if (found.size > PATCH_MAX_BYTES) throw new Error("the inverse patch is too large to file");
  const text = factory.runs.readArtifact(key, name, PATCH_MAX_BYTES);
  const facts = inspectPatch(text);
  if (facts.malformed) throw new Error(`the inverse patch is not one git writes: ${facts.malformed}`);
  if (facts.paths.length === 0) throw new Error("the inverse patch changes no file");
  const why = clip(String(result.summary ?? "").trim(), 600) || `${issue.commit.slice(0, 10)} is already in your checkout`;
  const body = `Takes ${issue.id} ("${issue.title}") out: ${why}. This patch is the inverse of its commit ${issue.commit.slice(0, 12)}. When it lands, ${issue.id} is undone.`;
  const created = await factory.store.createIssue({
    title: `Undo ${issue.id}`, body, plan: body, source: "human", by: entry.by ?? "human", type: "patch", state: "built", kind: "chore",
    priority: "high", safety: issue.safety || 6, tier: issue.tier ?? "", effort: issue.effort ?? "", undoes: issue.id,
    note: `undo of ${issue.id} filed as a patch`,
  });
  await factory.store.savePatch(created.id, text);
  const patch = {
    stage: "submitted",
    base_sha: SHA.test(String(result.base_sha)) ? String(result.base_sha) : issue.commit,
    files: facts.paths.length,
    insertions: facts.insertions,
    deletions: facts.deletions,
    paths: facts.paths.slice(0, 200),
    check: "",
    id: facts.id,
    change_id: facts.change,
    run_id: run.run_id,
    oversize: found.size > PATCH_SHOW_LIMIT ? { bytes: found.size, limit: PATCH_SHOW_LIMIT, largest: patchFileSizes(text).slice(0, 3) } : null,
  };
  await factory.store.update(created, (draft) => Object.assign(draft, { patch }));
  await factory.store.say(issue, "factory", "comment", `${created.id} takes this out: ${why}. This issue is undone when ${created.id} lands.`);
  return created;
}

export async function settleUndo(factory, entry, run, status, text) {
  factory.repo?.invalidate?.();
  const issue = factory.store.getIssue(entry.issue);
  if (!issue) return;
  if (status !== "succeeded") {
    await factory.store.say(issue, "factory", "undo failed", clip(text, 2000) || `undo ${status}`);
    return;
  }
  // A revert from before undo.jh returned its commit.
  if (entry.def === "revert") return settleRevertCommit(factory, issue, run);
  try {
    const result = factory.parseResult(run);
    const kind = String(result.status ?? "");
    if (kind === "needs_change") {
      await fileUndoIssue(factory, issue, entry, run, result);
      return;
    }
    if (kind !== "undone") throw new Error(`the undo returned an unknown status: ${clip(kind, 60) || "none"}`);
    if (issue.state !== "done") throw new Error(`${issue.id} is ${issue.state} now`);
    if (entry.shipped) throw new Error(`${issue.commit.slice(0, 10)} is already in your checkout, so it cannot be dropped`);
    const base = entry.base_sha;
    const parent = git(factory, "rev-parse", `${issue.commit}^`);
    const head = String(result.head ?? "");
    const rewritten = result.rewritten ?? {};
    const expected = list(git(factory, "rev-list", `${issue.commit}..${base}`));
    const applied = applyRewrite(factory, run, { base, onto: parent, head, bundle: result.bundle, rewritten, expected });
    if (applied.moved) {
      await factory.store.say(issue, "factory", "undo failed", "The clone moved while this was undone, so nothing changed. Press Undo again.");
      return;
    }
    const link = { validates: "undo", issue: issue.id, base_sha: base, head, rewritten, by: entry.by };
    if (await validateRewrite(factory, link)) return;
    await finishUndo(factory, issue, link);
  } catch (error) {
    await factory.store.say(issue, "factory", "undo failed", `The undo's result could not be applied: ${error.message}`);
  }
}

// A revert commit from a run started before this version.
async function settleRevertCommit(factory, issue, run) {
  let by;
  try {
    by = String(factory.parseResult(run).commit ?? "");
  } catch {
    by = "unknown";
  }
  await factory.store.update(issue, (draft, op) => {
    draft.reverted_by = by;
    op.transition("reverted", "human", `reverted by ${by.slice(0, 10)}`);
  });
  factory.refreshLanded?.();
}

// After an issue landed: one that undoes another makes that one undone.
export async function afterLanding(factory, issue) {
  if (!issue.undoes) return;
  const target = factory.store.getIssue(issue.undoes);
  if (!target || target.state !== "done") return;
  if (factory.changesWorkflows(target)) factory.flowsChanged = true;
  await factory.store.update(target, (draft, op) => {
    draft.reverted_by = issue.commit;
    op.transition("reverted", "factory", `undone by ${issue.id}, landed as ${issue.commit.slice(0, 10)}`);
  });
  await factory.releaseDependents(target, "reverted");
}

// ---- validating a rewrite ---------------------------------------------------

// validate_landed after a sync or an undo moved the clone. It rolls the
// clone back itself when the workflows would not load; a run that did not
// finish is rolled back here.
export async function settleValidated(factory, entry, run, status, text) {
  if (status === "succeeded") {
    if (entry.validates === "sync") return finishSync(factory, entry);
    const issue = factory.store.getIssue(entry.issue);
    if (issue?.state === "done") await finishUndo(factory, issue, entry);
    return;
  }
  if (factory.repo.head() !== entry.base_sha) {
    factory.repo.tryGit(factory.config.cloneDir, "reset", "--quiet", "--hard", entry.base_sha);
  }
  const why = clip(text, 1500) || `validation ${status}`;
  if (entry.validates === "sync") {
    await recordSync(factory, { status: "invalid", error: `with your ${factory.baseBranch} and the factory's commits together, the workflows would not load, so the clone stayed where it was: ${why}`, upstream: entry.upstream });
    return;
  }
  const issue = factory.store.getIssue(entry.issue);
  if (issue) await factory.store.say(issue, "factory", "undo failed", `Without this commit the workflows would not load, so the clone stayed where it was: ${why}`);
}

// ---- saving files -----------------------------------------------------------

export async function settleSave(factory, entry, run, status, text) {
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
  await factory.settingsSaved(entry, record.status === "succeeded");
  const ids = Object.keys(factory.store.state.saves);
  for (const id of ids.slice(0, Math.max(0, ids.length - 30))) delete factory.store.state.saves[id];
  await factory.store.saveState();
  if (record.status === "succeeded") factory.refreshLanded?.();
}

// The runs that write to the clone, or whose result moves it, and
// shipping, which must not see it change halfway. Integrate also holds the
// lane, but it works in a scratch copy and only reads the clone.
export const CLONE_WRITERS = ["sync", "undo", "validate_landed", "save_files", "ship"];

// Hands edited files to the host def that validates and commits them.
// Returns the run to poll.
export async function saveFiles(factory, files, message, remove = [], by = "human") {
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
      by, lane: true, save_dir: name, files: [...files.map((file) => file.path), ...remove],
    });
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}
