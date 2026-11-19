import assert from "node:assert/strict";
import { test } from "node:test";

import { triageTasks } from "./intake.mjs";
import { stageCall } from "./stages.mjs";

const plan = "### Goal\nDo it.";

test("triage tasks keep a valid tier and effort and drop unknown ones", () => {
  const tasks = triageTasks(null, { tasks: JSON.stringify([
    { title: "a", plan, tier: "deep", effort: "high" },
    { title: "b", plan, tier: "huge", effort: "extreme" },
    { title: "c", plan },
    { title: "d", plan, model: "sonnet" },
  ]) });
  assert.deepEqual(tasks.map((task) => [task.tier, task.effort]), [["deep", "high"], ["", ""], ["", ""], ["quick", ""]]);
});

test("a result with no task list takes tier and effort from its own fields", () => {
  const [task] = triageTasks(null, { title: "a", plan, tier: "quick", effort: "low" });
  assert.deepEqual([task.tier, task.effort], ["quick", "low"]);
});

const factory = { check: "npm test", forAgent: (text) => text, handoff: () => "", referencedIssues: () => "" };

test("build and merge are called with the issue's tier and effort", () => {
  const issue = { id: "I-1", title: "t", plan, body: "", feedback: "", type: "change", tier: "quick", effort: "low" };
  assert.deepEqual([stageCall(factory, "build", issue)[1].tier, stageCall(factory, "build", issue)[1].effort], ["quick", "low"]);
  const [def, args] = stageCall(factory, "merge", issue);
  assert.equal(def, "review_merge");
  assert.deepEqual([args.tier, args.effort], ["quick", "low"]);
});

test("an issue created before tier and effort existed passes empty values", () => {
  const issue = { id: "I-1", title: "t", plan, body: "", feedback: "", type: "change" };
  assert.deepEqual([stageCall(factory, "build", issue)[1].tier, stageCall(factory, "merge", issue)[1].effort], ["", ""]);
});
