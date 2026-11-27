// A ledger written before the check's stage key was renamed still loads.
// Stored state ids (merging, reviewed) and API fields (the merge field,
// review_merge) stay as they were; the review's recommendation "merge"
// becomes its status "approve" (migration 0007).

import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { openLedger } from "../server/boot.mjs";
import { STAGES, stageKey } from "../server/factory/stages.mjs";

const fixture = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "old-ledger");

test("an old ledger loads with its stored ids, and an issue in the old check goes to the agent review", async () => {
  const dir = mkdtempSync(join(tmpdir(), "old-ledger-"));
  try {
    cpSync(fixture, join(dir, "ledger"), { recursive: true });
    const store = await openLedger({ stateDir: dir, factoryVersion: "test" });
    const issue = store.getIssue("I-0007");
    assert.equal(issue.state, "built", "migration 0006: the agent review runs on its patch first");
    assert.equal(issue.review.status, "approve", "migration 0007: the review's recommendation is its status");
    assert.equal(issue.merge.auto, false);
    assert.equal(issue.merge.reasons[0], "risk 10 is above your threshold of 3");
    assert.equal(issue.patch.stage, "merged");
    assert.equal(issue.runs[0].def, "review_merge");
    assert.equal(issue.runs[0].label, "check-only");
    assert.equal(issue.history.at(-2).to, "merging");
    assert.equal(issue.history.at(-1).to, "built");
    assert.equal(store.state.active[0].stage, "merge", "the stored stage key is not rewritten on load");
    assert.equal(stageKey(store.state.active[0].stage), "check");
    assert.equal(STAGES[stageKey(store.state.active[0].stage)].during, "merging");
    assert.equal(STAGES[stageKey(store.state.active[0].stage)].from, "approved");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
