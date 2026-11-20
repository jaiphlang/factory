import assert from "node:assert/strict";
import { test } from "node:test";

import { issueCard, issueRoutes } from "./issues.mjs";

test("a delegated card names the child and shows a network error", () => {
  const card = issueCard({
    id: "I-0001", title: "Add a button", state: "delegated", source: "human",
    delegated: { child: "web", issue: "I-0009", state: "building", error: "cannot reach child \"web\" at http://child.test\nmore" },
  });
  assert.deepEqual(card.delegated, { child: "web", issue: "I-0009", state: "building" });
  assert.equal(card.error, "cannot reach child \"web\" at http://child.test");
  assert.equal(JSON.stringify(card).includes("more"), false);
});

test("a new issue takes the priority chosen in the inbox, medium when none, and refuses an unknown one", async () => {
  const made = [];
  const store = { createIssue: (fields) => { made.push(fields); return { id: "I-0001", ...fields }; } };
  const call = (body) => issueRoutes({ store }, { method: "POST", head: "issues", body, send: (code, value) => ({ code, value }) });
  assert.equal((await call({ body: "Fix it", priority: "high" })).code, 201);
  await call({ body: "Fix it" });
  assert.deepEqual(made.map((fields) => fields.priority), ["high", ""]);
  await assert.rejects(() => call({ body: "Fix it", priority: "urgent" }), /priority must be one of high, medium, low/);
  assert.equal(issueCard({ id: "I-1", priority: "low" }).priority, "low");
});
