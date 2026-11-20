import assert from "node:assert/strict";
import { test } from "node:test";

import { byPriority, normalizePriority } from "./priority.mjs";

test("a missing or unknown priority is medium", () => {
  assert.deepEqual([undefined, "", "urgent", "low", "high"].map(normalizePriority), ["medium", "medium", "medium", "low", "high"]);
});

test("high comes before medium before low, oldest first within one priority", () => {
  const issues = [
    { id: "I-1", priority: "low" }, { id: "I-2" }, { id: "I-3", priority: "high" },
    { id: "I-4", priority: "medium" }, { id: "I-5", priority: "high" }, { id: "I-6", priority: "low" },
  ];
  assert.deepEqual(byPriority(issues).map((issue) => issue.id), ["I-3", "I-5", "I-2", "I-4", "I-1", "I-6"]);
  assert.deepEqual(issues.map((issue) => issue.id), ["I-1", "I-2", "I-3", "I-4", "I-5", "I-6"], "the input is left as it was");
});
