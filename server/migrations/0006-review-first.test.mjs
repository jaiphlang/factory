import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { Store } from "../ledger/index.mjs";
import { id, touches, up } from "./0006-review-first.mjs";

const dirs = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function ledger() {
  const dir = mkdtempSync(join(tmpdir(), "m0006-"));
  dirs.push(dir);
  return new Store(join(dir, "ledger"));
}

async function seed(store, state, extra = {}) {
  const issue = await store.createIssue({ title: `in ${state}`, state: "queued" });
  await store.update(issue, (draft) => Object.assign(draft, { state, patch: { id: "p", change_id: "c", paths: ["a.txt"], check: "passed", base_sha: "abc", batch: { after: "" } }, ...extra }));
  return issue.id;
}

test("an issue waiting for the old check goes to the agent review; approved ones wait for Integrate", async () => {
  const store = ledger();
  const reviewed = await seed(store, "reviewed", { review_before_check: true, rebasing: "run-1", rebase_failures: 1 });
  const merging = await seed(store, "merging");
  const approved = await seed(store, "approved", { approved_patch_id: "p" });
  const landing = await seed(store, "landing");
  const failed = await seed(store, "attention", { failed_from: "reviewed" });
  const sync = await seed(store, "landing", { type: "sync" });
  await up({ store });
  const read = (issueId) => store.getIssue(issueId);
  assert.equal(read(reviewed).state, "built");
  assert.match(read(reviewed).history.at(-1).note, /agent review now runs on the builder's patch first/);
  assert.equal("review_before_check" in read(reviewed), false);
  assert.equal("rebasing" in read(reviewed), false);
  assert.equal("batch" in read(reviewed).patch, false);
  assert.equal(read(merging).state, "built");
  assert.equal(read(approved).state, "approved");
  assert.equal(read(approved).approved_patch_id, "p");
  assert.equal(read(landing).state, "attention");
  assert.equal(read(landing).failed_from, "approved");
  assert.match(read(landing).error, /may have committed/);
  assert.equal(read(failed).failed_from, "built", "a retry goes to the agent review, not straight to Integrate");
  assert.equal(read(sync).state, "landing", "a sync resolution keeps its own landing");

  const before = store.listIssues().map((issue) => JSON.stringify(issue)).join("\n");
  await up({ store });
  assert.equal(store.listIssues().map((issue) => JSON.stringify(issue)).join("\n"), before, "a second run changes nothing");
});

test("the migration names itself and what it touches", () => {
  assert.equal(id, "0006-review-first");
  assert.deepEqual(touches, ["ledger"]);
});
