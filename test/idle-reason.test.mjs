// Why nothing is running: one reason, computed from the scheduler's state and
// exposed as `idle` in /api/status. Null while work runs or nothing is to do.

import assert from "node:assert/strict";
import { test } from "node:test";

import { idleReason } from "../server/factory/idle.mjs";

function fake({ issues = [], active = [], paused = false, restarting = false, sync = false, conflict = null, budget = false, usage = "open", draining = false, missing = [] } = {}) {
  return {
    paused,
    draining: () => draining,
    missingDefs: new Set(missing),
    missingDefNote: (def) => `The workflows in the factory's clone have no ${def} def.`,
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

test("a worker that cannot start comes first and says what waits for it", () => {
  const down = (role, error) => ({ workers: { problems: () => [{ role, label: "x", kind: "down", error }] } });
  const reason = idleReason({ ...fake({ issues: [issue("I-1", "ready")], active: [{ def: "build" }] }), ...down("agent", "The agent worker (container) could not start: E_PARSE in flows/x.jh.") });
  assert.equal(reason.code, "worker_down");
  assert.match(reason.text, /^The agent worker \(container\) could not start: E_PARSE.* Agent work waits until it starts/);
  const host = idleReason({ ...fake({ issues: [issue("I-1", "approved")] }), ...down("host", "The host worker could not start: E_PARSE.") });
  assert.match(host.text, /Syncing and landing wait until it starts/);
  const all = idleReason({ ...fake({ issues: [issue("I-1", "ready")] }), ...down("all", "The worker could not start: E_PARSE.") });
  assert.match(all.text, /No work runs until it starts/);
});

test("a local worker on the shipped workflows holds agent work", () => {
  const shipped = { workers: { problems: () => [{ role: "all", label: "worker", kind: "shipped", error: "E_PARSE" }] } };
  const reason = idleReason({ ...fake({ issues: [issue("I-1", "ready")] }), ...shipped });
  assert.equal(reason.code, "worker_shipped");
  assert.match(reason.text, /shipped ones for syncing and landing only\. Agent work waits until the workflows load\.$/);
});

test("a failed agent refresh says when it is tried again", () => {
  const retrying = { flowsChanged: true, refresh: { attempts: 2, next: Date.now() + 2 * 60 * 1000 - 500 } };
  const reason = idleReason({ ...fake({ issues: [issue("I-1", "queued")], active: [{ def: "land" }] }), ...retrying });
  assert.equal(reason.code, "agent_refresh");
  assert.equal(reason.text, "The agent worker could not start on the changed workflows, so agent work waits; trying again in 2m.");
  assert.equal(idleReason({ ...fake({ issues: [issue("I-1", "queued")] }), ...retrying, flowsChanged: false }), null, "done once the refresh starts");
});

test("an automatic restart waiting for runs in flight says so, runs or not", () => {
  const reason = idleReason(fake({ issues: [issue("I-1", "ready")], active: [{ def: "build" }], draining: true }));
  assert.equal(reason.code, "updating");
  assert.match(reason.text, /restarts onto the newer factory code/);
});

test("a missing capacity or sync def holds work and names the def", () => {
  const reason = idleReason(fake({ issues: [issue("I-1", "ready")], missing: ["capacity"] }));
  assert.equal(reason.code, "missing_def");
  assert.match(reason.text, /no capacity def/);
  assert.equal(idleReason(fake({ issues: [issue("I-1", "ready")], missing: ["report_issue"] })), null, "a def that holds nothing else is not why nothing runs");
});
