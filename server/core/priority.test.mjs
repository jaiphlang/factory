import assert from "node:assert/strict";
import { test } from "node:test";

import { byPriority, isPriority, normalizePriority, PRIORITIES, priorityFromSeverity } from "./priority.mjs";

test("a missing or unknown priority is medium", () => {
  assert.deepEqual([undefined, "", "urgent", "low", "high"].map(normalizePriority), ["medium", "medium", "medium", "low", "high"]);
});

test("all five priorities are valid and anything else is not", () => {
  assert.deepEqual(PRIORITIES, ["very high", "high", "medium", "low", "lowest"]);
  assert.deepEqual(["lowest", "low", "medium", "high", "very high", "Very High", "veryhigh", "urgent"].map(isPriority), [true, true, true, true, true, false, false, false]);
});

test("very high comes first and lowest last", () => {
  const issues = ["lowest", "low", "very high", "high", "medium"].map((priority, i) => ({ id: `I-${i}`, priority }));
  assert.deepEqual(byPriority(issues).map((issue) => issue.priority), ["very high", "high", "medium", "low", "lowest"]);
});

test("audit severity maps onto priority; unknown labels map to nothing", () => {
  assert.deepEqual(
    ["info", "low", "medium", "high", "critical", "INFO", "", "urgent"].map(priorityFromSeverity),
    ["low", "low", "medium", "high", "high", "low", "", ""],
  );
});

test("high comes before medium before low, oldest first within one priority", () => {
  const issues = [
    { id: "I-1", priority: "low" }, { id: "I-2" }, { id: "I-3", priority: "high" },
    { id: "I-4", priority: "medium" }, { id: "I-5", priority: "high" }, { id: "I-6", priority: "low" },
  ];
  assert.deepEqual(byPriority(issues).map((issue) => issue.id), ["I-3", "I-5", "I-2", "I-4", "I-1", "I-6"]);
  assert.deepEqual(issues.map((issue) => issue.id), ["I-1", "I-2", "I-3", "I-4", "I-5", "I-6"], "the input is left as it was");
});
