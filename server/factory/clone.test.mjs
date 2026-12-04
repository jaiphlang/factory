// Sync and undo rewrite the factory's history in a scratch copy and publish
// a bundle; settling moves the clone to it after checking it, and each
// landed issue's commit follows the rewrite. Here the scratch work the
// flows do (lib/history.jh, tested in history.test.jh) is done with git
// directly, and the real settle code moves a real clone. A save restarts
// the worker only when it writes the workflows.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { ActionError } from "../core/errors.mjs";
import { Store } from "../ledger/index.mjs";
import { Repo } from "../workspace/repo.mjs";
import { settleSave } from "./clone.mjs";
import { recordSync } from "./sync-record.mjs";
import { Factory } from "./index.mjs";

const roots = [];
after(() => roots.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const git = (cwd, ...argv) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...argv], { cwd, encoding: "utf8" }).trim();

function commit(dir, path, text, subject = path) {
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), text);
  git(dir, "add", "-A");
  git(dir, "commit", "--quiet", "-m", subject);
  return git(dir, "rev-parse", "HEAD");
}

// Your checkout (workspace), the factory's clone of it, a real ledger, and
// the real Factory with its dispatch recorded and each run's artifacts in a
// folder of its own.
function setup() {
  const root = mkdtempSync(join(tmpdir(), "factory-rewrite-"));
  roots.push(root);
  const workspace = join(root, "work");
  mkdirSync(workspace);
  git(workspace, "init", "--quiet", "--initial-branch", "main");
  commit(workspace, "a.txt", "one\ntwo\nthree\n", "base");
  const cloneDir = join(root, "clone");
  git(root, "clone", "--quiet", workspace, cloneDir);
  const config = { workspace, cloneDir, flowsRel: "flows", handoffDir: join(root, "handoff"), maxConcurrent: 2 };
  const repo = Object.assign(new Repo(config), { branch: "main" });
  const store = new Store(join(root, "ledger"));
  store.state.active = [];
  const artifacts = join(root, "artifacts");
  const runs = {
    keyForRunId: (runId) => runId,
    artifactFile(key, name) {
      const file = join(artifacts, key, name);
      try {
        return { file, size: statSync(file).size };
      } catch {
        return null;
      }
    },
    readArtifact: (key, name) => readFileSync(join(artifacts, key, name), "utf8"),
  };
  const factory = new Factory({ config, store, workers: {}, runs, repo });
  factory.dispatched = [];
  factory.dispatch = async (def, args, link, on = null) => {
    const run = { run_id: `run-${factory.dispatched.length + 1}` };
    factory.dispatched.push({ def, args, link, ...(on ? { on } : {}) });
    await store.addActive({ run_id: run.run_id, def, ...link });
    return run;
  };
  // A scratch copy of the clone, as the flows open one.
  const scratch = (name) => {
    const dir = join(root, `scratch-${name}`);
    rmSync(dir, { recursive: true, force: true });
    git(root, "clone", "--quiet", "--shared", cloneDir, dir);
    return dir;
  };
  // The commits from `onto` to the scratch copy's head, as the run's bundle.
  const publish = (runId, dir, onto, name) => {
    mkdirSync(join(artifacts, runId), { recursive: true });
    git(dir, "branch", "--force", "rewritten", "HEAD");
    git(dir, "bundle", "create", "--quiet", join(artifacts, runId, name), `${onto}..rewritten`);
  };
  const land = async (id, path, text) => {
    const sha = commit(cloneDir, path, text, id);
    const issue = await store.createIssue({ title: `Landed ${id}`, state: "done" });
    await store.update(issue, (draft) => {
      draft.commit = sha;
    });
    return issue;
  };
  return { root, workspace, cloneDir, repo, store, factory, scratch, publish, land, artifacts };
}

const asRun = (fields) => ({ run_id: "run-1", result_text: JSON.stringify(fields) });

test("sync: with nothing unshipped the clone fast-forwards to your main", async () => {
  const { workspace, cloneDir, factory, repo } = setup();
  const upstream = commit(workspace, "b.txt", "yours\n", "your commit");
  assert.equal(repo.needsSync(), true);
  await factory.startSync({ by: "factory" });
  const [{ def, args, link }] = factory.dispatched;
  assert.equal(def, "sync");
  assert.deepEqual(args, { upstream, branch: "main", feedback: "" });
  assert.equal(git(cloneDir, "rev-parse", "refs/factory/upstream"), upstream, "the factory fetched your commit for the run");
  await factory.settleSync({ run_id: "run-1", ...link }, asRun({ status: "fast-forwarded", head: upstream, rewritten: {}, summary: "ff" }), "succeeded", "");
  assert.equal(repo.head(), upstream);
  assert.equal(repo.needsSync(), false);
  assert.equal(factory.store.state.sync.ok, true);
  assert.equal(factory.store.state.sync.status, "fast-forwarded");
});

test("sync: with the agent worker down it runs on the host worker, so a fix for broken workflows can come in", async () => {
  const { workspace, factory } = setup();
  commit(workspace, "b.txt", "yours\n", "your commit");
  const host = { label: "host worker" };
  factory.workers = { up: (role) => role === "host", host };
  await factory.startSync();
  const [sent] = factory.dispatched;
  assert.equal(sent.on, host);
  assert.equal(sent.link.role, "host", "it settles from the worker that runs it");
});

test("sync: unshipped commits are rebased onto your main, and each landed issue's commit follows", async () => {
  const { workspace, cloneDir, factory, repo, scratch, publish, land } = setup();
  const one = await land("I-0001", "c.txt", "factory\n");
  const two = await land("I-0002", "a.txt", "one\ntwo\nthree\nfour\n");
  const old = [one.commit, two.commit];
  const upstream = commit(workspace, "d.txt", "yours\n", "your commit");
  await factory.startSync();
  const { link } = factory.dispatched[0];
  // The run: replay both onto your commit.
  const dir = scratch("sync");
  git(dir, "checkout", "--quiet", "--detach", upstream);
  const rewritten = {};
  for (const sha of old) {
    git(dir, "cherry-pick", sha);
    rewritten[sha] = git(dir, "rev-parse", "HEAD");
  }
  const head = git(dir, "rev-parse", "HEAD");
  publish("run-1", dir, upstream, "synced.bundle");
  await factory.settleSync({ run_id: "run-1", ...link }, asRun({ status: "rebased", head, rewritten, summary: "Replayed 2", bundle: "synced.bundle" }), "succeeded", "");
  assert.equal(factory.store.state.sync.status, "rebased", factory.store.state.sync.error);
  assert.equal(repo.head(), head);
  assert.equal(repo.needsSync(), false);
  assert.equal(git(cloneDir, "rev-list", "--merges", "HEAD"), "", "history stays linear");
  assert.equal(factory.store.getIssue(one.id).commit, rewritten[old[0]]);
  assert.equal(factory.store.getIssue(two.id).commit, rewritten[old[1]]);
  assert.equal(factory.dispatched.length, 1, "no workflow changed: nothing to validate");
});

test("sync: a clone whose commits are all on your main as equivalent patches moves to it, and each landed issue's commit follows", async () => {
  const { workspace, factory, repo, land } = setup();
  const one = await land("I-0001", "c.txt", "factory\n");
  const two = await land("I-0002", "d.txt", "more\n");
  // Your main has the same patches under other hashes (a history rewrite).
  const mine = [commit(workspace, "c.txt", "factory\n", "same one"), commit(workspace, "d.txt", "more\n", "same two")];
  await factory.startSync();
  const { link } = factory.dispatched[0];
  const rewritten = { [one.commit]: mine[0], [two.commit]: mine[1] };
  await factory.settleSync({ run_id: "run-1", ...link }, asRun({ status: "fast-forwarded", head: mine[1], rewritten, summary: "moved", bundle: "" }), "succeeded", "");
  assert.equal(factory.store.state.sync.status, "fast-forwarded", factory.store.state.sync.error);
  assert.equal(repo.head(), mine[1]);
  assert.equal(factory.store.getIssue(one.id).commit, mine[0]);
  assert.equal(factory.store.getIssue(two.id).commit, mine[1]);
});

test("sync: a fast-forward that leaves an unshipped commit unaccounted for is not applied", async () => {
  const { workspace, factory, repo, land } = setup();
  const one = await land("I-0001", "c.txt", "factory\n");
  const upstream = commit(workspace, "d.txt", "yours\n", "your commit");
  await factory.startSync();
  const { link } = factory.dispatched[0];
  const base = repo.head();
  await factory.settleSync({ run_id: "run-1", ...link }, asRun({ status: "fast-forwarded", head: upstream, rewritten: {}, summary: "moved" }), "succeeded", "");
  assert.equal(factory.store.state.sync.status, "failed");
  assert.equal(repo.head(), base);
  assert.equal(factory.store.getIssue(one.id).commit, one.commit);
});

test("sync: a result that does not account for every unshipped commit, or a clone that moved, is not applied", async () => {
  const { workspace, factory, repo, scratch, publish, land } = setup();
  const one = await land("I-0001", "c.txt", "factory\n");
  const upstream = commit(workspace, "d.txt", "yours\n", "your commit");
  await factory.startSync();
  const { link } = factory.dispatched[0];
  const base = repo.head();
  const dir = scratch("sync");
  git(dir, "checkout", "--quiet", "--detach", upstream);
  git(dir, "cherry-pick", one.commit);
  const head = git(dir, "rev-parse", "HEAD");
  publish("run-1", dir, upstream, "synced.bundle");
  const run = (rewritten) => asRun({ status: "rebased", head, rewritten, bundle: "synced.bundle" });
  await factory.settleSync({ run_id: "run-1", ...link }, run({}), "succeeded", "");
  assert.equal(repo.head(), base, "nothing moved");
  assert.match(factory.store.state.sync.error, /not the commits that had to be replayed/);
  assert.equal(factory.store.getIssue(one.id).commit, one.commit);
  // The clone moved under it: nothing is applied, and the next tick syncs again.
  await factory.settleSync({ run_id: "run-1", ...link, base_sha: upstream }, run({ [one.commit]: head }), "succeeded", "");
  assert.equal(factory.store.state.sync, null);
  assert.equal(repo.head(), base);
});

test("sync: a conflict recover could not resolve holds the lane until you retry with a note", async () => {
  const { workspace, factory, repo, land } = setup();
  await land("I-0001", "a.txt", "one\ntwo\nthree\nfour\n");
  commit(workspace, "a.txt", "one\ntwo\nthree\nmine\n", "your edit");
  await factory.startSync();
  const { link } = factory.dispatched[0];
  const base = repo.head();
  await factory.store.removeActive("run-1");
  const summary = "abc (Landed I-0001) conflicts in a.txt, and it could not be resolved: waiting for capacity";
  await factory.settleSync({ run_id: "run-1", ...link }, asRun({ status: "unresolved", head: base, rewritten: {}, summary }), "succeeded", "");
  assert.equal(repo.head(), base);
  assert.equal(factory.store.state.sync.status, "unresolved");
  assert.equal(factory.syncProblem(), summary);
  assert.equal(factory.laneHeld(), true);
  assert.equal(await factory.driveLane([]), null);
  assert.equal(factory.dispatched.length, 1, "a stopped sync is not repeated by itself");
  assert.match(factory.laneHoldStatus().text, /stopped on a conflict/);

  await factory.retrySync("keep both lines, mine first");
  assert.equal(factory.dispatched.length, 2);
  assert.equal(factory.dispatched[1].def, "sync");
  assert.equal(factory.dispatched[1].args.feedback, "keep both lines, mine first");
  assert.equal(factory.dispatched[1].link.by, "human");
  await assert.rejects(factory.retrySync(""), ActionError, "one writer at a time");
});

test("sync: a rebase that changes the workflows is validated before landed issues follow it, and rolled back when invalid", async () => {
  const { workspace, factory, repo, scratch, publish, land } = setup();
  // Both sides change the workflows: together they were never validated.
  const one = await land("I-0001", "flows/factory.jh", "# v2\n");
  const upstream = commit(workspace, "flows/lib.jh", "# yours\n", "your workflow change");
  const attempt = async () => {
    factory.dispatched = [];
    factory.store.state.active = [];
    await factory.startSync();
    const { link } = factory.dispatched[0];
    const dir = scratch("sync");
    git(dir, "checkout", "--quiet", "--detach", upstream);
    git(dir, "cherry-pick", one.commit);
    const head = git(dir, "rev-parse", "HEAD");
    publish("run-1", dir, upstream, "synced.bundle");
    await factory.settleSync({ run_id: "run-1", ...link }, asRun({ status: "rebased", head, rewritten: { [one.commit]: head }, bundle: "synced.bundle" }), "succeeded", "");
    return { head, base: link.base_sha, validation: factory.dispatched[1] };
  };
  const first = await attempt();
  assert.equal(first.validation.def, "validate_landed");
  assert.equal(first.validation.link.validates, "sync");
  assert.equal(repo.head(), first.head, "the clone is at the rebase while it is validated");
  assert.equal(factory.store.getIssue(one.id).commit, one.commit, "not before it is valid");
  await factory.settleValidated({ run_id: "run-2", ...first.validation.link }, null, "failed", "the workflows would not load");
  assert.equal(repo.head(), first.base, "rolled back");
  assert.equal(factory.store.state.sync.status, "invalid");
  assert.equal(factory.laneHeld(), true);

  const second = await attempt();
  await factory.settleValidated({ run_id: "run-2", ...second.validation.link }, { result_text: "{}" }, "succeeded", "");
  assert.equal(factory.store.state.sync.status, "rebased");
  assert.equal(factory.store.getIssue(one.id).commit, second.head);
  assert.equal(factory.flowsChanged, true);
});

test("undo: an unshipped commit is dropped, the commits after it are replayed, and the issue is undone", async () => {
  const { cloneDir, factory, repo, scratch, publish, land } = setup();
  const one = await land("I-0001", "c.txt", "factory\n");
  const two = await land("I-0002", "e.txt", "more\n");
  const parent = git(cloneDir, "rev-parse", `${one.commit}^`);
  await factory.undo(one.id);
  const [{ def, args, link }] = factory.dispatched;
  assert.equal(def, "undo");
  assert.deepEqual(args, { id: one.id, commit: one.commit, shipped: "false" });
  const dir = scratch("undo");
  git(dir, "checkout", "--quiet", "--detach", parent);
  git(dir, "cherry-pick", two.commit);
  const head = git(dir, "rev-parse", "HEAD");
  publish("run-1", dir, parent, "undone.bundle");
  await factory.settleUndo({ run_id: "run-1", ...link, def }, asRun({ status: "undone", head, rewritten: { [two.commit]: head }, bundle: "undone.bundle", patch: "" }), "succeeded", "");
  const undone = factory.store.getIssue(one.id);
  assert.equal(undone.state, "reverted", undone.thread.at(-1)?.text);
  assert.match(undone.history.at(-1).note, /dropped from the factory's clone before it shipped/);
  assert.equal(repo.head(), head);
  assert.equal(repo.inHistory(one.commit), false);
  assert.equal(factory.store.getIssue(two.id).commit, head);
});

test("undo: a shipped commit files an Undo issue with the inverse patch, which undoes the issue when it lands", async () => {
  const { root, workspace, cloneDir, factory, artifacts, land } = setup();
  const one = await land("I-0001", "c.txt", "factory\n");
  git(workspace, "pull", "--quiet", "--ff-only", cloneDir, "main");
  await factory.undo(one.id, "human");
  const [{ def, args, link }] = factory.dispatched;
  assert.equal(args.shipped, "true");
  // The run's inverse patch, written on the head.
  const dir = join(root, "scratch-inverse");
  git(root, "clone", "--quiet", cloneDir, dir);
  git(dir, "revert", "--no-edit", one.commit);
  mkdirSync(join(artifacts, "run-1"), { recursive: true });
  writeFileSync(join(artifacts, "run-1", "undo.patch"), `${git(dir, "format-patch", "--stdout", "-1", "HEAD")}\n`);
  const base = git(cloneDir, "rev-parse", "HEAD");
  await factory.settleUndo({ run_id: "run-1", ...link, def }, asRun({ status: "needs_change", patch: "undo.patch", base_sha: base, rewritten: {}, summary: "it is in your checkout" }), "succeeded", "");
  const filed = factory.store.listIssues().find((issue) => issue.undoes === one.id);
  assert.ok(filed, factory.store.getIssue(one.id).thread.at(-1)?.text);
  assert.equal(filed.title, `Undo ${one.id}`);
  assert.equal(filed.type, "patch");
  assert.equal(filed.priority, "high");
  assert.equal(filed.state, "built", "straight to the agent review: no build");
  assert.equal(filed.source, "human");
  assert.deepEqual(filed.patch.paths, ["c.txt"]);
  assert.equal(filed.patch.base_sha, base);
  assert.equal(factory.store.getIssue(one.id).state, "done", "undone only when the Undo issue lands");
  await factory.store.removeActive("run-1");
  await assert.rejects(factory.undo(one.id), /already undoes/);

  await factory.store.update(filed, (draft) => Object.assign(draft, { commit: "f".repeat(40), state: "done" }));
  await factory.afterLanding(filed);
  const undone = factory.store.getIssue(one.id);
  assert.equal(undone.state, "reverted");
  assert.equal(undone.reverted_by, filed.commit);
});

test("undo refuses an issue that has not landed", async () => {
  const { factory, store } = setup();
  const open = await store.createIssue({ title: "Not landed", state: "ready" });
  await assert.rejects(factory.undo(open.id), /has not landed/);
});

test("a save restarts the worker only when it writes the workflows", async () => {
  const fake = () => ({
    config: { flowsRel: "flows", handoffDir: mkdtempSync(join(tmpdir(), "factory-handoff-")) },
    flowsChanged: false,
    store: { state: { saves: {}, active: [] }, saveState() {} },
    parseResult: (run) => JSON.parse(run.result_text),
    settingsSaved() {},
  });
  const settings = fake();
  await settleSave(settings, { run_id: "a", files: [".jaiph/factory/factory.json"] }, { result_text: '{"commit":"c1"}' }, "succeeded", "");
  assert.equal(settings.flowsChanged, false);
  const flows = fake();
  await settleSave(flows, { run_id: "b", files: ["flows/build.jh"] }, { result_text: '{"commit":"c2"}' }, "succeeded", "");
  assert.equal(flows.flowsChanged, true);
});

test("sync: the error's since time is kept while the same error persists and cleared when the sync succeeds", async () => {
  const factory = { store: { state: {}, saveState() {} }, baseBranch: "main", log() {} };
  await recordSync(factory, { status: "failed", error: "conflict in a.txt", upstream: "u" });
  const first = factory.store.state.sync.since;
  assert.ok(first, "a failing sync records when its error began");
  factory.store.state.sync.since = "2026-01-01T00:00:00.000Z";
  factory.store.state.sync.at = "2026-01-01T00:00:00.000Z";
  await recordSync(factory, { status: "failed", error: "conflict in a.txt", upstream: "u" });
  assert.equal(factory.store.state.sync.since, "2026-01-01T00:00:00.000Z", "the same error keeps its start");
  assert.notEqual(factory.store.state.sync.at, "2026-01-01T00:00:00.000Z", "while at is the latest attempt");
  await recordSync(factory, { status: "failed", error: "another problem", upstream: "u" });
  assert.notEqual(factory.store.state.sync.since, "2026-01-01T00:00:00.000Z", "a different error starts again");
  await recordSync(factory, { ok: true, status: "in-sync", upstream: "u" });
  assert.equal(factory.store.state.sync.since, undefined, "success clears it");
});
