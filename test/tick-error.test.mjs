// Known failures become one sentence; a tick error that repeats becomes one issue.

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { dedupeLines, explainError } from "../server/core/explain.mjs";
import { Store } from "../server/ledger/index.mjs";
import { clearTickError, recordTickError, REPEAT_MS } from "../server/factory/tick-error.mjs";

test("worker exit before listening: repeated lines fold, flow and env key are named", () => {
  const raw = "agent worker exited with code 1 before listening:\nE_ENV_MISSING flows/chaos.jh needs FACTORY_CHAOS_CMD\nE_ENV_MISSING flows/chaos.jh needs FACTORY_CHAOS_CMD\nE_ENV_MISSING flows/chaos.jh needs FACTORY_CHAOS_CMD";
  const out = explainError(raw);
  assert.match(out.sentence, /flows\/chaos\.jh/);
  assert.match(out.sentence, /FACTORY_CHAOS_CMD/);
  assert.equal(out.sentence.includes("\n"), false);
  assert.equal(out.details.split("\n").filter((l) => l.startsWith("E_ENV_MISSING")).length, 1);
  assert.match(out.details, /×3/);
  assert.match(explainError("host worker exited with code 2 before listening:\nboom").sentence, /stopped before it was ready/);
});

test("dedupeLines keeps first-seen order", () => {
  assert.equal(dedupeLines("a\nb\na\n\nc"), "a (×2)\nb\nc");
});

test("a missing image, a git lock, a stash error and a missing check command", () => {
  assert.match(explainError("Unable to find image 'jaiph-worker:1' locally").sentence, /image jaiph-worker:1 is not on this machine/);
  assert.match(explainError("fatal: Unable to create '/r/.git/index.lock': File exists.").sentence, /locked/);
  assert.match(explainError("error: could not stash changes").sentence, /stash/);
  assert.match(explainError("sh: 1: pnpm: not found").sentence, /check command \(pnpm\) was not found/);
});

test("a worker call that times out is known and names that worker", () => {
  const raw = "agent worker (container) timed out on GET /runs/run-1: The operation was aborted due to timeout";
  const out = explainError(raw);
  assert.equal(out.known, true);
  assert.equal(out.sentence, "The agent worker (container) timed out. Check it or restart it.");
  assert.match(out.details, /GET \/runs\/run-1/);
  assert.equal(out.sentence.includes("\n"), false);
});

test("unknown errors get a short generic sentence and keep the raw text", () => {
  const out = explainError("something odd\nat x (y.js:1)");
  assert.equal(out.known, false);
  assert.match(out.sentence, /unexpected error/);
  assert.match(out.details, /at x/);
});

function factory() {
  return { store: new Store(mkdtempSync(join(tmpdir(), "tick-"))), log() {}, lastError: "", errorRun: null };
}
const RAW = "agent worker exited with code 1 before listening:\nE_ENV_MISSING flows/a.jh KEY_ONE";

test("a repeating tick error opens exactly one issue, updates it, and closes it when the error stops", async () => {
  const f = factory();
  const t0 = 1_000_000;
  await recordTickError(f, RAW, t0);
  await recordTickError(f, RAW, t0 + 60_000);
  assert.equal(f.store.listIssues().length, 0, "a short-lived error is only a banner");
  assert.match(f.lastError, /KEY_ONE/);
  await recordTickError(f, RAW, t0 + REPEAT_MS + 1);
  await recordTickError(f, RAW + "\nmore", t0 + REPEAT_MS + 5000);
  await recordTickError(f, RAW, t0 + REPEAT_MS + 9000);
  const issues = f.store.listIssues();
  assert.equal(issues.length, 1);
  assert.match(issues[0].body, /KEY_ONE/);
  assert.equal(issues[0].priority, "high");
  assert.equal("severity" in issues[0], false);
  await clearTickError(f);
  assert.equal(f.lastError, "");
  assert.equal(f.store.listIssues()[0].state, "rejected");
  await recordTickError(f, RAW, t0 + 10 * REPEAT_MS);
  await recordTickError(f, RAW, t0 + 12 * REPEAT_MS);
  assert.equal(f.store.listIssues().length, 2, "a new episode opens a new issue");
});

test("an issue already in progress is left open with a note when the error stops", async () => {
  const f = factory();
  await recordTickError(f, RAW, 0);
  await recordTickError(f, RAW, REPEAT_MS + 1);
  const [issue] = f.store.listIssues();
  await f.store.transition(issue, "building", "factory");
  await clearTickError(f);
  assert.equal(f.store.getIssue(issue.id).state, "building");
  assert.equal(f.store.getIssue(issue.id).thread.at(-1).kind, "comment");
});

test("an issue holding the patch its build asked about is not closed as unstarted", async () => {
  const f = factory();
  await recordTickError(f, RAW, 0);
  await recordTickError(f, RAW, REPEAT_MS + 1);
  const [issue] = f.store.listIssues();
  await f.store.update(issue, (draft, op) => {
    draft.patch = { stage: "built", check: "passed", paths: ["a.js"] };
    op.transition("building", "factory");
  });
  await f.store.transition(issue, "needs_info", "agent", "the builder guessed about the requirements");
  await clearTickError(f);
  assert.equal(f.store.getIssue(issue.id).state, "needs_info", "its patch is not dropped by closing it");
  assert.equal(f.store.getIssue(issue.id).thread.at(-1).kind, "comment");
});
