import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { Store } from "../ledger/index.mjs";
import { id, touches, up } from "./0007-review-status.mjs";

const dirs = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function ledger() {
  const dir = mkdtempSync(join(tmpdir(), "m0007-"));
  dirs.push(dir);
  return new Store(join(dir, "ledger"));
}

async function seed(store, review) {
  const issue = await store.createIssue({ title: "reviewed", state: "queued" });
  await store.update(issue, (draft) => Object.assign(draft, { state: "review", review }));
  return issue.id;
}

test("a stored recommendation becomes the review's status, and its reason the reason", async () => {
  const store = ledger();
  const merge = await seed(store, { recommendation: "merge", verdict_reason: "Small and tested.", summary: "s", notes: "" });
  const replan = await seed(store, { recommendation: "replan", verdict_reason: "Wrong module.", summary: "s", notes: "n" });
  const reject = await seed(store, { recommendation: "reject", summary: "s", notes: "n" });
  const odd = await seed(store, { recommendation: "maybe", summary: "s", notes: "" });
  const none = await seed(store, null);
  await up({ store });
  const review = (issue) => store.getIssue(issue).review;
  assert.deepEqual(review(merge), { status: "approve", reason: "Small and tested.", summary: "s", notes: "" });
  assert.equal(review(replan).status, "reject");
  assert.equal(review(replan).reason, "Wrong module.");
  assert.equal(review(reject).status, "reject");
  assert.equal("reason" in review(reject), false);
  assert.equal(review(odd).status, "unsure");
  assert.equal(review(none), null);
  assert.equal(id, "0007-review-status");
  assert.deepEqual(touches, ["ledger"]);
});

test("running it again changes nothing", async () => {
  const store = ledger();
  const issue = await seed(store, { recommendation: "merge", verdict_reason: "Fine.", summary: "s", notes: "" });
  await up({ store });
  const once = JSON.stringify(store.getIssue(issue));
  await up({ store });
  assert.equal(JSON.stringify(store.getIssue(issue)), once);
});
