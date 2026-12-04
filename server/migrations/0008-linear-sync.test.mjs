import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { Store } from "../ledger/index.mjs";
import { id, touches, up } from "./0008-linear-sync.mjs";

const dirs = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function ledger() {
  const dir = mkdtempSync(join(tmpdir(), "m0008-"));
  dirs.push(dir);
  return new Store(join(dir, "ledger"));
}

async function seed(store, state, type) {
  const issue = await store.createIssue({ title: `${type} in ${state}`, state: "queued", type });
  await store.update(issue, (draft) => {
    draft.state = state;
  });
  return issue.id;
}

test("an open sync-conflict issue is closed with a note, and the sync record that named it is dropped", async () => {
  const store = ledger();
  const open = await seed(store, "review", "sync");
  const landed = await seed(store, "done", "sync");
  const change = await seed(store, "approved", "change");
  store.state.sync = { ok: false, error: "conflict", upstream: "abc", conflict: { issue: open, files: ["a.txt"] } };
  store.state.conflict_approval = { issue: open, text: `Approve ${open} to unblock merging` };
  await store.saveState();
  await up({ store });
  const read = (issueId) => store.getIssue(issueId);
  assert.equal(read(open).state, "rejected");
  assert.match(read(open).thread.at(-1).text, /no longer resolved in an issue/);
  assert.equal(read(landed).state, "done", "a landed one stays as it was");
  assert.equal(read(change).state, "approved");
  assert.equal(store.state.sync, null);
  assert.equal("conflict_approval" in store.state, false);

  const before = store.listIssues().map((issue) => JSON.stringify(issue)).join("\n");
  await up({ store });
  assert.equal(store.listIssues().map((issue) => JSON.stringify(issue)).join("\n"), before, "a second run changes nothing");
});

test("a sync record without a conflict issue stays", async () => {
  const store = ledger();
  store.state.sync = { ok: false, error: "git fetch failed", upstream: "abc" };
  await store.saveState();
  await up({ store });
  assert.equal(store.state.sync.error, "git fetch failed");
});

test("the migration names itself and what it touches", () => {
  assert.equal(id, "0008-linear-sync");
  assert.deepEqual(touches, ["ledger"]);
});
