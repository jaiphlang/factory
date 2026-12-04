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

function seed(store, review) {
  const issue = store.createIssue({ title: "reviewed", state: "queued" });
  store.update(issue, (draft) => Object.assign(draft, { state: "review", review }));
  return issue.id;
}

test("a stored recommendation becomes the review's status, and its reason the reason", () => {
  const store = ledger();
  const merge = seed(store, { recommendation: "merge", verdict_reason: "Small and tested.", summary: "s", notes: "" });
  const replan = seed(store, { recommendation: "replan", verdict_reason: "Wrong module.", summary: "s", notes: "n" });
  const reject = seed(store, { recommendation: "reject", summary: "s", notes: "n" });
  const odd = seed(store, { recommendation: "maybe", summary: "s", notes: "" });
  const none = seed(store, null);
  up({ store });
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

test("running it again changes nothing", () => {
  const store = ledger();
  const issue = seed(store, { recommendation: "merge", verdict_reason: "Fine.", summary: "s", notes: "" });
  up({ store });
  const once = JSON.stringify(store.getIssue(issue));
  up({ store });
  assert.equal(JSON.stringify(store.getIssue(issue)), once);
});
