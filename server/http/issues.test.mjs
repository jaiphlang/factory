import assert from "node:assert/strict";
import { test } from "node:test";

import { issueCard } from "./issues.mjs";

test("a delegated card names the child and shows a network error", () => {
  const card = issueCard({
    id: "I-0001", title: "Add a button", state: "delegated", source: "human",
    delegated: { child: "web", issue: "I-0009", state: "building", error: "cannot reach child \"web\" at http://child.test\nmore" },
  });
  assert.deepEqual(card.delegated, { child: "web", issue: "I-0009", state: "building" });
  assert.equal(card.error, "cannot reach child \"web\" at http://child.test");
  assert.equal(JSON.stringify(card).includes("more"), false);
});
