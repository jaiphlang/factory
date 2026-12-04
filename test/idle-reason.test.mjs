// Why nothing is running: one reason, computed from the scheduler's state and
// exposed as `idle` in /api/status. Null while work runs or nothing is to do.

import assert from "node:assert/strict";
import { test } from "node:test";

import { idleReason } from "../server/factory/idle.mjs";
import { noteWaitReasons } from "../server/factory/waiting.mjs";
import { updateInPlace } from "../server/core/recipe.mjs";

function fake({ issues = [], active = [], paused = false, restarting = false, sync = false, budget = false, usage = "open", missing = [] } = {}) {
  return {
    paused,
    missingDefs: new Set(missing),
    missingDefNote: (def) => `The workflows in the factory's clone have no ${def} def.`,
    config: { maxConcurrent: 4 },
    store: { state: { active, sync: sync ? { ok: false, status: "unresolved", error: "conflict" } : null }, listIssues: () => issues, getIssue: (id) => issues.find((issue) => issue.id === id), saveIssue() {}, update(ref, recipe, options) { return updateInPlace((id) => this.getIssue(id), ref, recipe, options); }, draft(ref) { return typeof ref === "string" ? this.getIssue(ref) : ref; }, },
    workers: { restarting },
    baseBranch: "main",
    repo: { needsSync: () => sync },
    syncProblem: () => (sync ? "conflict" : ""),
    budget: () => ({ exhausted: budget }),
    usage: () => ({ state: usage, last: usage === "holding" ? { why: "Claude is at 93% (limit 90%)" } : null }),
    laneBusy: () => false,
  };
}
const issue = (id, state, after = "", extra = {}) => ({ id, state, after, ...extra });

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

test("merges held by a sync that stopped on a conflict say so", async () => {
  const reason = idleReason(fake({ issues: [issue("I-1", "approved")], sync: true }));
  assert.equal(reason.code, "sync_conflict");
  assert.equal(reason.text, "Merging and landing wait: taking your main stopped on a conflict the agent could not resolve. Retry the sync, with a note for the agent if it helps.");
  // The hold is the lane's (your branch), not another issue's.
  const issues = [issue("I-1", "approved")];
  await noteWaitReasons(fake({ issues, sync: true }), issues);
  assert.equal(issues[0].wait_kind, "lane");
  assert.match(issues[0].waiting, /^Merging and landing wait: taking your main/);
});

test("no sync idle reason while nothing waits to integrate, or once your branch is taken", () => {
  assert.equal(idleReason(fake({ issues: [issue("I-1", "done")], sync: true })), null);
  assert.equal(idleReason(fake({ issues: [issue("I-1", "approved")] })), null);
});

test("daily budget used up", () => {
  assert.equal(idleReason(fake({ issues: [issue("I-1", "ready")], budget: true })).code, "budget");
});

test("agent capacity held", async () => {
  const issues = [issue("I-1", "queued")];
  const factory = fake({ issues, usage: "holding" });
  await noteWaitReasons(factory, issues);
  assert.equal(issues[0].wait_kind, "capacity");
  assert.equal(idleReason(factory).code, "capacity");
});

test("waiting on `after` dependencies names them", async () => {
  const issues = [issue("I-1", "ready", "I-5"), issue("I-2", "ready", "I-6"), issue("I-5", "plan_review"), issue("I-6", "needs_info")];
  const factory = fake({ issues });
  await noteWaitReasons(factory, issues);
  assert.equal(issues[0].wait_kind, "blocked");
  const reason = idleReason(factory);
  assert.equal(reason.code, "after");
  assert.match(reason.text, /I-5, I-6/);
  // Something else can start: no reason, even once waiting is written.
  const extra = [...issues, issue("I-3", "ready")];
  await noteWaitReasons(fake({ issues: extra }), extra);
  assert.equal(idleReason(fake({ issues: extra })), null);
});

test("a slot wait is the idle reason only when the wait is for a slot", () => {
  const queued = issue("I-1", "queued", "", { waiting: "waiting for an agent slot: 4 of 4 in use by I-2", wait_kind: "slot" });
  assert.equal(idleReason(fake({ issues: [queued] })).code, "slots");
  const legacy = issue("I-1", "queued", "", { waiting: "waiting for an agent slot: 4 of 4 in use by I-2" });
  assert.equal(idleReason(fake({ issues: [legacy] })).code, "slots", "an old slot note with no wait_kind still counts");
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

test("a missing capacity or sync def holds work and names the def", () => {
  const reason = idleReason(fake({ issues: [issue("I-1", "ready")], missing: ["capacity"] }));
  assert.equal(reason.code, "missing_def");
  assert.match(reason.text, /no capacity def/);
  assert.equal(idleReason(fake({ issues: [issue("I-1", "ready")], missing: ["report_issue"] })), null, "a def that holds nothing else is not why nothing runs");
});
