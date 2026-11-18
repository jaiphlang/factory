import assert from "node:assert/strict";
import { test } from "node:test";

import { triageTasks } from "./intake.mjs";
import { stageCall } from "./stages.mjs";

const plan = "### Goal\nDo it.";

test("triage tasks keep a valid model and effort and drop unknown ones", () => {
  const tasks = triageTasks(null, { tasks: JSON.stringify([
    { title: "a", plan, model: "opus", effort: "high" },
    { title: "b", plan, model: "gpt", effort: "extreme" },
    { title: "c", plan },
  ]) });
  assert.deepEqual(tasks.map((task) => [task.model, task.effort]), [["opus", "high"], ["", ""], ["", ""]]);
});

test("a result with no task list takes model and effort from its own fields", () => {
  const [task] = triageTasks(null, { title: "a", plan, model: "sonnet", effort: "low" });
  assert.deepEqual([task.model, task.effort], ["sonnet", "low"]);
});

const factory = { check: "npm test", forAgent: (text) => text, handoff: () => "", referencedIssues: () => "" };

test("build and merge are called with the issue's model and effort", () => {
  const issue = { id: "I-1", title: "t", plan, body: "", feedback: "", type: "change", model: "sonnet", effort: "low" };
  assert.deepEqual([stageCall(factory, "build", issue)[1].model, stageCall(factory, "build", issue)[1].effort], ["sonnet", "low"]);
  const [def, args] = stageCall(factory, "merge", issue);
  assert.equal(def, "review_merge");
  assert.deepEqual([args.model, args.effort], ["sonnet", "low"]);
});

test("an issue created before model and effort existed passes empty values", () => {
  const issue = { id: "I-1", title: "t", plan, body: "", feedback: "", type: "change" };
  assert.deepEqual([stageCall(factory, "build", issue)[1].model, stageCall(factory, "merge", issue)[1].effort], ["", ""]);
});
