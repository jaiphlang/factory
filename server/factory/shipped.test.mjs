// Shipped is derived, never stored on an issue: each ship records its commit
// and time, and a landed issue is shipped once its commit is in a recorded
// ship's commit. The Ship station counts the landed issues still waiting.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Repo } from "../workspace/repo.mjs";
import { driveShip, landedWaiting, lastShip, queueShip, settleShip, shippedMarks, ships } from "./ship.mjs";

const git = (cwd, ...argv) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...argv], { cwd, encoding: "utf8" }).trim();

function commit(dir, path, subject) {
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), `${subject}\n`);
  git(dir, "add", "-A");
  git(dir, "commit", "--quiet", "-m", subject);
  return git(dir, "rev-parse", "HEAD");
}

// Your checkout and the factory's clone of it; issues land in the clone.
function setup() {
  const workspace = mkdtempSync(join(tmpdir(), "shipped-work-"));
  git(workspace, "init", "--quiet", "--initial-branch", "main");
  commit(workspace, "README.md", "start");
  const cloneDir = join(mkdtempSync(join(tmpdir(), "shipped-clone-")), "clone");
  git(workspace, "clone", "--quiet", workspace, cloneDir);
  const repo = Object.assign(new Repo({ workspace, cloneDir }), { branch: "main" });
  const issues = [];
  const factory = {
    repo,
    baseBranch: "main",
    config: { workspace },
    defParams: { ship: ["commit", "target", "branch"] },
    store: { state: { pull: null, active: [] }, saveState() {}, logDispatch() {}, listIssues: () => issues },
    log() {},
    laneBusy: () => false,
    needsDef: () => true,
    async dispatch() {},
  };
  const land = (id) => issues.push({ id, title: id, state: "done", commit: commit(cloneDir, `${id}.md`, id) });
  // A ship as the factory runs it: queued, dispatched (it notes what it
  // carries), then the flow fast-forwards your checkout and returns its head.
  const ship = async () => {
    await queueShip(factory);
    await driveShip(factory);
    git(workspace, "pull", "--quiet", "--ff-only", cloneDir, "main");
    await settleShip(factory, { def: "ship", run_id: "r", by: "human" }, { result_text: JSON.stringify({ status: "shipped", commit: git(workspace, "rev-parse", "HEAD"), steps: [], reason: "" }) }, "succeeded", "");
  };
  return { factory, issues, land, ship, cloneDir };
}

test("a landed issue is shipped once a ship's commit contains it; the Ship count is what waits", async () => {
  const { factory, issues, land, ship } = setup();
  land("I-0001");
  land("I-0002");
  assert.equal(landedWaiting(factory), 2, "no ship yet: the landed issues your checkout lacks");
  await ship();
  const first = lastShip(factory);
  assert.deepEqual(first.issues, ["I-0001", "I-0002"], "the ship carried them, oldest first");
  assert.equal(first.commits, 2);
  land("I-0003");
  const marks = shippedMarks(factory);
  assert.deepEqual(marks.get(issues[0].commit), { commit: first.commit, at: first.at });
  assert.deepEqual(marks.get(issues[1].commit), { commit: first.commit, at: first.at });
  assert.equal(marks.has(issues[2].commit), false, "landed after the ship: not shipped");
  assert.equal(landedWaiting(factory), 1);
  await ship();
  assert.equal(ships(factory).length, 2);
  assert.equal(shippedMarks(factory).get(issues[2].commit).commit, lastShip(factory).commit);
  assert.equal(shippedMarks(factory).get(issues[0].commit).commit, first.commit, "the first ship that carried it");
  assert.equal(landedWaiting(factory), 0);
});

test("a reverted or open issue never counts as waiting to ship", () => {
  const { factory, issues, land } = setup();
  land("I-0001");
  issues[0].state = "reverted";
  issues.push({ id: "I-0002", title: "open", state: "building" });
  assert.equal(landedWaiting(factory), 0);
});

test("an old ledger: its last successful pull counts as a ship; with none, your checkout decides", async () => {
  const { factory, issues, land, cloneDir } = setup();
  land("I-0001");
  land("I-0002");
  const head = git(cloneDir, "rev-parse", "HEAD~1");
  factory.store.state.pull = { at: "2026-11-01T10:00:00.000Z", ok: true, head, pending: false };
  assert.deepEqual(ships(factory), [{ commit: head, at: "2026-11-01T10:00:00.000Z" }]);
  assert.equal(shippedMarks(factory).get(issues[0].commit).commit, head);
  assert.equal(landedWaiting(factory), 1);
  factory.store.state.pull = { at: "2026-11-01T10:00:00.000Z", ok: false, refused: true, error: "x" };
  assert.deepEqual(ships(factory), []);
  assert.equal(shippedMarks(factory).size, 0, "no ship recorded: no issue is marked");
  assert.equal(landedWaiting(factory), 2, "the landed issues among the commits ahead of your checkout");
});

test("a refused or failed ship records no ship", async () => {
  const { factory } = setup();
  await settleShip(factory, { def: "ship", run_id: "r", by: "human" }, { result_text: JSON.stringify({ status: "refused", commit: "", steps: [], reason: "your checkout has uncommitted changes in 2 files" }) }, "succeeded", "");
  await settleShip(factory, { def: "ship", run_id: "r", by: "human" }, { result_text: "" }, "failed", "boom");
  assert.equal(factory.store.state.ships, undefined);
  assert.equal(lastShip(factory), null);
});

test("a ship commit that is not a hash is never passed to git", () => {
  const { factory, issues, land } = setup();
  land("I-0001");
  factory.store.state.ships = [{ commit: "--all", at: "2026-11-01T10:00:00.000Z" }];
  assert.equal(shippedMarks(factory).has(issues[0].commit), false);
});
