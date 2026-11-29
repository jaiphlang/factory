import assert from "node:assert/strict";
import { test } from "node:test";

import { atLeast, higher, requiredRole } from "./roles.mjs";

const need = (method, head, rest = {}) => requiredRole({ method, head, ...rest });

test("every read needs a viewer", () => {
  for (const head of ["status", "issues", "settings", "files", "runs", "schedules"]) assert.equal(need("GET", head), "viewer");
});

test("an approver decides on issues, files, attaches and asks the assistant", () => {
  for (const action of ["approve_plan", "revise_plan", "approve", "request_changes", "answer", "comment", "reject", "cancel"]) {
    assert.equal(need("POST", "issues", { id: "I-1", sub: "action", body: { action } }), "approver", action);
  }
  assert.equal(need("POST", "issues"), "approver");
  assert.equal(need("POST", "attachments"), "approver");
  assert.equal(need("POST", "assistant"), "approver");
  assert.equal(need("POST", "children", { id: "web", sub: "issues", body: { action: "approve" } }), "approver");
});

test("everything else is an admin's, including actions the table does not name", () => {
  for (const action of ["undo", "retry", "reopen", "send_to_build", "priority", "something-new", ""]) {
    assert.equal(need("POST", "issues", { id: "I-1", sub: "action", body: { action } }), "admin", action);
  }
  for (const [head, id, sub] of [["settings"], ["schedules"], ["schedules", "s1", "run"], ["clone", "ship"], ["clone", "sync"], ["pause"], ["restart"], ["update"], ["token"], ["files", "save"], ["skills"], ["factories", "web", "start"], ["runs", "r1", "cancel"], ["sessions", "end-all"], ["issues", "I-1", "delegate"], ["something-new"]]) {
    assert.equal(need("POST", head, { id, sub, body: {} }), "admin", [head, id, sub].join("/"));
  }
  assert.equal(need("POST", "children", { id: "web", sub: "settings", body: {} }), "admin");
});

test("signing out is open to every role", () => {
  assert.equal(need("POST", "logout"), "viewer");
});

test("roles are ordered, and no role is never enough", () => {
  assert.ok(atLeast("admin", "approver") && atLeast("approver", "approver") && !atLeast("viewer", "approver"));
  assert.ok(!atLeast("", "viewer") && !atLeast(undefined, "viewer") && !atLeast("owner", "viewer"));
  assert.equal(higher("viewer", "admin"), "admin");
  assert.equal(higher("", "viewer"), "viewer");
  assert.equal(higher("approver", ""), "approver");
  assert.equal(higher("", ""), "");
});

test("tokens are an admin's to read and to change", () => {
  assert.equal(need("GET", "tokens"), "admin");
  assert.equal(need("POST", "tokens"), "admin");
  assert.equal(need("POST", "tokens", { id: "abc", sub: "revoke", body: {} }), "admin");
});
