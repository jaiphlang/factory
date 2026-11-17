// Which issue to open after the human approves a plan.

import assert from "node:assert/strict";
import { test } from "node:test";
import { nextNeedsYou } from "../web/lib/format.js";

const list = [{ id: "I-0001" }, { id: "I-0002" }, { id: "I-0003" }];

test("skips the current issue and returns the first other one", () => {
  assert.equal(nextNeedsYou(list, "I-0001"), "I-0002");
  assert.equal(nextNeedsYou(list, "I-0002"), "I-0001");
});

test("returns null when nothing else needs the human", () => {
  assert.equal(nextNeedsYou([{ id: "I-0001" }], "I-0001"), null);
  assert.equal(nextNeedsYou([], "I-0001"), null);
  assert.equal(nextNeedsYou(undefined, "I-0001"), null);
});
