import assert from "node:assert/strict";
import { test } from "node:test";

import { assertActionFields, assertParentActionFields, fieldsFor } from "./action-fields.mjs";
import { HttpError } from "./errors.mjs";

test("each action lists only the fields it accepts", () => {
  assert.deepEqual([...fieldsFor("approve")].sort(), ["action", "text", "via"]);
  assert.deepEqual([...fieldsFor("approve_plan")].sort(), ["action", "plan", "text", "via"]);
  assert.deepEqual([...fieldsFor("retry")].sort(), ["action", "fresh"]);
  assert.deepEqual([...fieldsFor("cancel")].sort(), ["action"]);
  assert.deepEqual([...fieldsFor("priority")].sort(), ["action", "priority"]);
  assert.deepEqual([...fieldsFor("reject")].sort(), ["action", "dependents", "text", "via"]);
  assert.equal(fieldsFor("approve").has("by"), false);
  assert.equal(fieldsFor("approve").has("note"), false);
});

test("a wrong field is 400 naming the field, never its value", () => {
  const note = "secret note that must not appear";
  assert.throws(() => assertActionFields("approve", { action: "approve", note }), (error) => {
    assert.ok(error instanceof HttpError);
    assert.equal(error.status, 400);
    assert.match(error.message, /approve does not take note; use text for a note/);
    assert.equal(error.message.includes(note), false);
    return true;
  });
  assert.throws(() => assertActionFields("retry", { action: "retry", note }), (error) => {
    assert.equal(error.status, 400);
    assert.match(error.message, /^retry does not take note$/);
    assert.equal(error.message.includes("use text"), false);
    return true;
  });
  assert.throws(() => assertActionFields("cancel", { action: "cancel", fresh: true }), (error) => {
    assert.equal(error.status, 400);
    assert.match(error.message, /^cancel does not take fresh$/);
    return true;
  });
  assert.doesNotThrow(() => assertActionFields("approve", { action: "approve", text: "ok", via: "parent" }));
  assert.doesNotThrow(() => assertActionFields("approve_plan", { action: "approve_plan", plan: "### Goal", text: "go" }));
  assert.doesNotThrow(() => assertActionFields("reject", { action: "reject", text: "no", dependents: { "I-2": "triage" } }));
  assert.doesNotThrow(() => assertActionFields("retry", { action: "retry", fresh: true }));
  assert.doesNotThrow(() => assertActionFields("priority", { action: "priority", priority: "low" }));
});

test("the parent proxy refuses a field it will not forward", () => {
  assert.throws(() => assertParentActionFields({ action: "approve", note: "x" }), (error) => {
    assert.equal(error.status, 400);
    assert.match(error.message, /approve does not take note; use text for a note/);
    return true;
  });
  assert.throws(() => assertParentActionFields({ action: "reject", dependents: {} }), (error) => {
    assert.equal(error.status, 400);
    assert.match(error.message, /reject does not take dependents/);
    return true;
  });
  assert.doesNotThrow(() => assertParentActionFields({ action: "approve_plan", text: "fine", plan: "p", via: "parent" }));
});
