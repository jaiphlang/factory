// What an outside issue's outcome may include. Agent text stays off a public
// tracker when the issue has an untrusted origin, including a trusted issue
// that inherited the mark.

import assert from "node:assert/strict";
import { test } from "node:test";

import { inheritMarks } from "./intake.mjs";
import { outcomeMessage } from "./outcomes.mjs";

const factory = { baseBranch: "main" };
const SUMMARY = "Agent wrote this summary.";
const WHY = "Cannot reproduce the failure.";
const LANDED = "Jaiph Factory landed a change for this issue as commit `abcdef123456` on `main` (approved by a maintainer). It is in the factory's clone and reaches the repository when a maintainer ships it.";
const DECLINED = "Jaiph Factory is not working on this issue.";

const outside = (id, trusted, fields = {}) => ({
  id,
  state: "done",
  commit: "abcdef1234567890",
  external: { type: "github", trusted },
  untrusted: "",
  audited: "",
  review: { summary: SUMMARY },
  thread: [{ kind: "declined", text: WHY }],
  ...fields,
});

test("a trusted issue that inherited an untrusted mark gets only the fixed sentence", () => {
  const from = outside("I-0001", false);
  const done = outside("I-0002", true);
  inheritMarks(done, from);
  assert.equal(done.untrusted, "I-0001");
  assert.equal(outcomeMessage(factory, done), LANDED);

  const rejected = outside("I-0003", true, { state: "rejected" });
  inheritMarks(rejected, from);
  assert.equal(outcomeMessage(factory, rejected), DECLINED);
});

test("a trusted issue with no untrusted mark includes agent text, and an untrusted author does not", () => {
  assert.equal(outcomeMessage(factory, outside("I-0004", true)), `${LANDED}\n\n${SUMMARY}`);
  assert.equal(outcomeMessage(factory, outside("I-0005", false, { state: "rejected" })), DECLINED);
  assert.equal(outcomeMessage(factory, outside("I-0006", false)), LANDED);
});

test("an audited mark does not withhold agent text", () => {
  const audited = outside("I-0007", true, { state: "rejected", audited: "I-0009" });
  assert.equal(outcomeMessage(factory, audited), `${DECLINED}\n\n${WHY}`);
});
