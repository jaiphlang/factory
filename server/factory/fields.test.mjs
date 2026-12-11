import assert from "node:assert/strict";
import { test } from "node:test";

import { recordFieldChange } from "./fields.mjs";

test("a changed field becomes one history entry with the old value, the new value and who", () => {
  const issue = { priority: "medium", history: [] };
  recordFieldChange(issue, "priority", "low", "human");
  assert.equal(issue.priority, "low");
  assert.equal(issue.history.length, 1);
  const [entry] = issue.history;
  assert.equal(entry.field, "priority");
  assert.equal(entry.from, "medium");
  assert.equal(entry.to, "low");
  assert.equal(entry.by, "human");
  assert.equal(entry.note, "priority medium → low");
  assert.ok(entry.at);
});

test("the same value writes nothing", () => {
  const issue = { priority: "medium", history: [{ to: "queued" }] };
  recordFieldChange(issue, "priority", "medium", "human");
  assert.equal(issue.history.length, 1);
  assert.equal(issue.priority, "medium");
});

test("an equal number and string write nothing", () => {
  const issue = { safety: 6, history: [] };
  recordFieldChange(issue, "safety", "6", "triage");
  assert.equal(issue.history.length, 0);
  assert.equal(issue.safety, 6);
});

test("a number is recorded as the text the history log reloads", () => {
  const issue = { safety: 9, history: [] };
  recordFieldChange(issue, "safety", 7, "triage");
  assert.equal(issue.safety, 7);
  assert.equal(issue.history[0].from, "9");
  assert.equal(issue.history[0].to, "7");
});

test("a missing history list is created", () => {
  const issue = { after: "I-2" };
  recordFieldChange(issue, "after", "", "waitingFor");
  assert.equal(issue.after, "");
  assert.equal(issue.history[0].field, "after");
  assert.equal(issue.history[0].from, "I-2");
  assert.equal(issue.history[0].to, "");
  assert.equal(issue.history[0].by, "waitingFor");
});
