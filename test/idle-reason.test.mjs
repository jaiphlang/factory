// Why nothing is running: one reason, computed from the scheduler's state and
// exposed as `idle` in /api/status. Null while work runs or nothing is to do.

import assert from "node:assert/strict";
import { test } from "node:test";

import { idleReason } from "../server/factory/idle.mjs";

function fake({ issues = [], active = [], paused = false, restarting = false, sync = false, conflict = null, budget = false, usage = "open" } = {}) {
  return {
    paused,
    store: { state: { active }, listIssues: () => issues, getIssue: (id) => issues.find((issue) => issue.id === id) },
    workers: { restarting },
    repo: { needsSync: () => sync },
    syncProblem: () => (sync ? "conflict" : ""),
    conflictIssue: () => conflict,
    budget: () => ({ exhausted: budget }),
    usage: () => ({ state: usage }),
  };
}
const issue = (id, state, after = "") => ({ id, state, after });

test("nothing to do, or work running: no reason", () => {
  assert.equal(idleReason(fake()), null);
  assert.equal(idleReason(fake({ issues: [issue("I-1", "ready")], active: [{ def: "build" }] })), null);
  assert.equal(idleReason(fake({ issues: [issue("I-1", "done")], paused: true })), null);
});

test("paused", () => {
  assert.equal(idleReason(fake({ issues: [issue("I-1", "ready")], paused: true })).code, "paused");
});

test("a worker restarting", () => {
  assert.equal(idleReason(fake({ issues: [issue("I-1", "queued")], restarting: true })).code, "worker_restarting");
});

test("merges held by a sync conflict name the issue resolving it", () => {
  const reason = idleReason(fake({ issues: [issue("I-1", "reviewed")], sync: true, conflict: { id: "I-9" } }));
  assert.equal(reason.code, "sync_conflict");
  assert.match(reason.text, /I-9/);
});

test("daily budget used up", () => {
  assert.equal(idleReason(fake({ issues: [issue("I-1", "ready")], budget: true })).code, "budget");
});

test("agent capacity held", () => {
  assert.equal(idleReason(fake({ issues: [issue("I-1", "queued")], usage: "holding" })).code, "capacity");
});

test("waiting on `after` dependencies names them", () => {
  const issues = [issue("I-1", "ready", "I-5"), issue("I-2", "ready", "I-6"), issue("I-5", "plan_review"), issue("I-6", "needs_info")];
  const reason = idleReason(fake({ issues }));
  assert.equal(reason.code, "after");
  assert.match(reason.text, /I-5, I-6/);
  // Something else can start: no reason.
  assert.equal(idleReason(fake({ issues: [...issues, issue("I-3", "ready")] })), null);
});

test("a worker that cannot start comes first and says why", () => {
  const reason = idleReason({ ...fake({ issues: [issue("I-1", "ready")], active: [{ def: "build" }] }), workers: { down: ["The agent worker (container) could not start: E_PARSE in flows/x.jh."] } });
  assert.equal(reason.code, "worker_down");
  assert.match(reason.text, /^The agent worker \(container\) could not start: E_PARSE/);
});
