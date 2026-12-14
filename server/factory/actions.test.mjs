import assert from "node:assert/strict";
import { test } from "node:test";

import { ActionError } from "../core/errors.mjs";
import { act, cancelActiveRun } from "./actions.mjs";
import { dependentChoices, dependentsOf, settleDependents } from "./dependents.mjs";
import { mergeDecision } from "./gates.mjs";
import { inheritReferenceMarks as markReferences } from "./stages.mjs";
import { updateInPlace } from "../core/recipe.mjs";

function issue(state, extra = {}) {
  return {
    id: "I-1",
    state,
    type: "change",
    thread: [],
    history: [],
    runs: extra.runs ?? [],
    ...extra,
  };
}

function workerError(status, message) {
  const error = new Error(`agent worker POST /runs/run-1/cancel: ${status} ${message}`);
  error.status = status;
  return error;
}

function factory(current, { active = [], failCancel, issues = [current] } = {}) {
  const cancelled = [];
  const logs = [];
  const saved = [];
  return {
    cancelled,
    logs,
    saved,
    log: (message) => logs.push(message),
    inheritReferenceMarks(target) { return markReferences(this, target); },
    cancelActiveRun(target, who) { return cancelActiveRun(this, target, who); },
    dependentsOf(id) { return dependentsOf(this, id); },
    dependentChoices(target, map) { return dependentChoices(this, target, map); },
    settleDependents(closed, choices, options) { return settleDependents(this, closed, choices, options); },
    store: {
      getIssue: (id) => issues.find((item) => item.id === id) ?? null,
      listIssues: () => issues,
      say(target, by, kind, text) {
        target.thread.push({ by, kind, text });
      },
      transition(target, to, by, note) {
        target.history.push({ from: target.state, to, by, note });
        target.state = to;
      },
      saveIssue(target) { saved.push(target.id); },
      update(ref, recipe, options) { const target = updateInPlace((id) => this.getIssue?.(id), ref, recipe, options); this.saveIssue?.(target); return target; },
      draft(ref) { return typeof ref === "string" ? this.getIssue?.(ref) : ref; },
      removeActive(runId) {
        this.state.active = this.state.active.filter((entry) => entry.run_id !== runId);
      },
      saveState() {},
      state: { active },
    },
    workers: {
      byRun: (entry) => ({
        cancel: async (runId) => {
          cancelled.push({ role: entry.role, runId });
          if (failCancel) await failCancel(entry, runId);
        },
      }),
    },
  };
}

async function comment(current, text = "please also handle retries", extra) {
  const app = factory(current, extra);
  await act(app, current.id, "comment", { text });
  return app;
}

test("a note on an open issue goes back to triage", async () => {
  const current = issue("plan_review");
  const app = await comment(current);
  assert.equal(app.cancelled.length, 0);
  assert.equal(current.state, "queued");
  assert.equal(current.history.at(-1).note, "sent back to triage");
  const { at, ...last } = current.thread.at(-1);
  assert.ok(at);
  assert.deepEqual(last, { by: "human", kind: "comment", text: "please also handle retries" });
});

test("a note while building cancels the run then requeues", async () => {
  const current = issue("building", { runs: [{ run_id: "run-1", def: "build", status: "running" }] });
  const app = await comment(current, "stop and rethink", {
    active: [{ issue: "I-1", run_id: "run-1", role: "agent" }],
  });
  assert.deepEqual(app.cancelled, [{ role: "agent", runId: "run-1" }]);
  assert.equal(current.runs[0].status, "cancelled");
  assert.equal(app.store.state.active.length, 0);
  assert.equal(current.state, "queued");
  assert.equal(current.thread.at(-1).text, "stop and rethink");
});

test("a note on an already queued issue stays queued", async () => {
  const current = issue("queued");
  await comment(current);
  assert.equal(current.state, "queued");
  assert.equal(current.history.length, 0);
  assert.equal(current.thread.length, 1);
});

test("a note on a closed issue is refused and recorded nowhere", async () => {
  for (const state of ["done", "rejected", "reverted", "split"]) {
    const current = issue(state);
    await assert.rejects(() => comment(current), ActionError);
    assert.equal(current.state, state);
    assert.equal(current.history.length, 0);
    assert.equal(current.thread.length, 0);
  }
});

test("a note in approved, building and review cancels any run and returns to triage", async () => {
  for (const state of ["approved", "building", "review"]) {
    const runs = [{ run_id: "run-1", def: "build", status: "running" }];
    const current = issue(state, { runs, patch: { id: "old" } });
    const active = state === "building" ? [{ issue: "I-1", run_id: "run-1", role: "agent" }] : [];
    const app = await comment(current, "rethink", { active });
    assert.equal(app.cancelled.length, active.length);
    assert.equal(current.state, "queued");
    assert.equal(current.thread.at(-1).text, "rethink");
    assert.equal(current.patch.id, "old");
  }
});

test("a note on a delegated issue stays with the child", async () => {
  const current = issue("delegated", { delegated: { child: "web", issue: "I-9", state: "building", error: "" } });
  await comment(current, "ship the icon too");
  assert.equal(current.state, "delegated");
  assert.deepEqual(current.delegated, { child: "web", issue: "I-9", state: "building", error: "" });
  assert.equal(current.history.length, 0);
  assert.equal(current.thread.at(-1).text, "ship the icon too");
});

test("a note that takes a child failure back clears the delegation", async () => {
  const current = issue("needs_info", { delegated: { child: "web", issue: "I-9", state: "rejected", error: "" } });
  await comment(current, "do it here");
  assert.equal(current.state, "queued");
  assert.equal(current.delegated, null);
  assert.equal(current.thread.at(-1).text, "do it here");
});

test("reopening a rejected delegation clears it so a later question is ours", async () => {
  const current = issue("rejected", { delegated: { child: "web", issue: "I-9", state: "attention", error: "" } });
  await act(factory(current), current.id, "reopen");
  assert.equal(current.state, "queued");
  assert.equal(current.delegated, null);
  assert.equal(current.history.at(-1).note, "reopened");
});

test("a note on a delegated result in review clears it, keeps the patch, and sends the issue back", async () => {
  const patch = { id: "old", check: "passed" };
  const current = issue("review", { patch, delegated: { child: "web", issue: "I-9", state: "done", error: "" } });
  await comment(current, "build it here instead");
  assert.equal(current.state, "queued");
  assert.equal(current.delegated, null);
  assert.equal(current.patch, patch);
});

test("accept and dismiss are gone: a new issue never waits to be accepted", async () => {
  for (const action of ["accept", "dismiss"]) {
    await assert.rejects(act(factory(issue("queued")), "I-1", action), /unknown action/);
  }
});

test("approving a child result does not land a patch the issue already holds", async () => {
  for (const check of ["passed", "failed"]) {
    const patch = { id: "old", check };
    const current = issue("review", {
      patch,
      approved_patch_id: "old",
      delegated: { child: "web", issue: "I-9", state: "done", error: "" },
    });
    await act(factory(current), current.id, "approve");
    assert.equal(current.state, "done");
    assert.equal(current.approved_patch_id, "");
    assert.equal(current.patch, patch);
    assert.equal(current.history.at(-1).note, "result on web approved");
  }
});

test("requesting changes on a child result is refused while an old patch remains", async () => {
  const current = issue("review", {
    patch: { id: "old", check: "passed" },
    delegated: { child: "web", issue: "I-9", state: "done", error: "" },
  });
  await assert.rejects(() => act(factory(current), current.id, "request_changes", { text: "again" }), /built on web/);
  assert.equal(current.state, "review");
  assert.equal(current.patch.id, "old");
});

test("an empty note is refused", async () => {
  const current = issue("ready");
  await assert.rejects(() => comment(current, "  "), ActionError);
  assert.equal(current.state, "ready");
  assert.equal(current.thread.length, 0);
});

test("the priority changes in any open state, a run in flight included, and nowhere else", async () => {
  for (const state of ["queued", "ready", "building"]) {
    const current = issue(state, { priority: "medium" });
    const app = factory(current);
    let saved = 0;
    app.store.saveIssue = () => { saved += 1; };
    await act(app, current.id, "priority", { priority: "high" });
    assert.deepEqual([current.priority, current.state, saved], ["high", state, 1]);
    assert.deepEqual(app.cancelled, []);
  }
  await assert.rejects(() => act(factory(issue("queued")), "I-1", "priority", { priority: "urgent" }), ActionError);
  await assert.rejects(() => act(factory(issue("done")), "I-1", "priority", { priority: "high" }), ActionError);
});

const AUTO = { policy: { min_safety: 8, auto_land: "low", auto_land_max_lines: 200, sensitive_paths: [] } };
const decided = (current) => mergeDecision(AUTO, { ...current, safety: 10, external: null, source: "human", review: { status: "approve" }, patch: { check: "passed" } }, { lines: 4, paths: ["src/a.js"] });
const named = (id, fields) => ({ id, title: `Title of ${id}`, state: "queued", body: "outside text", plan: "", external: null, untrusted: "", audited: "", source: "human", thread: [], ...fields });

test("approving a submitted patch inherits marks from an id only in the final plan", async () => {
  const origins = [
    [named("I-0901", { external: { type: "github", trusted: false } }), "untrusted"],
    [named("I-0902", { source: "audit:security_audit" }), "audited"],
  ];
  for (const [origin, field] of origins) {
    const current = issue("plan_review", {
      id: "I-0100", type: "patch", plan: "### Goal\nDo the work.", body: "The patch.", feedback: "", thread: [],
      untrusted: "", audited: "", external: null, source: "human",
    });
    assert.equal([current.body, current.feedback, current.plan].join("\n").includes(origin.id), false);
    await act(factory(current, { issues: [current, origin] }), current.id, "approve_plan", { plan: `### Goal\nDo the work.\n\nSee ${origin.id}.` });
    assert.equal(current.state, "built");
    assert.equal(current[field], origin.id);
    assert.equal(current[field === "untrusted" ? "audited" : "untrusted"], "");
    const decision = decided(current);
    assert.equal(decision.auto, false);
    assert.match(decision.reasons.join("\n"), new RegExp(origin.id));
  }

  // The id was already in the plan triage wrote; approving without an edit still marks it.
  const kept = issue("plan_review", {
    id: "I-0100", type: "patch", plan: "### Goal\nSee I-0901.", body: "The patch.", feedback: "", thread: [],
    untrusted: "", audited: "", external: null, source: "human",
  });
  const outside = origins[0][0];
  await act(factory(kept, { issues: [kept, outside] }), kept.id, "approve_plan", {});
  assert.equal(kept.untrusted, "I-0901");
  assert.equal(decided(kept).auto, false);

  const plain = issue("plan_review", {
    id: "I-0100", type: "patch", plan: "### Goal\nDo the work.", body: "The patch.", feedback: "", thread: [],
    untrusted: "", audited: "", external: null, source: "human",
  });
  await act(factory(plain, { issues: [plain, ...origins.map(([origin]) => origin)] }), plain.id, "approve_plan", { plan: "### Goal\nDo the work, carefully." });
  assert.equal(plain.state, "built");
  assert.equal(plain.untrusted, "");
  assert.equal(plain.audited, "");
  assert.deepEqual(decided(plain), { auto: true, reasons: [] });
});

test("an approved plan sends a submitted patch past the build", async () => {
  const current = issue("plan_review", { type: "patch", plan: "### Goal\nAdd it." });
  await act(factory(current), current.id, "approve_plan", {});
  assert.equal(current.state, "built", "the agent review reads it first");
  assert.match(current.history.at(-1).note, /skips the build/);
});

test("Send to build takes a submitted patch that failed in Integrate, and nothing else", async () => {
  const failed = () => issue("attention", { type: "patch", failed_from: "approved", error: "The check command failed once the submitted patch was replayed.", patch: { id: "p" } });
  const current = failed();
  await act(factory(current), current.id, "send_to_build", {});
  assert.equal(current.state, "ready");
  assert.match(current.feedback, /check command failed/, "without a note the failure is the builder's feedback");
  assert.equal(current.error, "");
  const noted = failed();
  await act(factory(noted), noted.id, "send_to_build", { text: "Keep the old name." });
  assert.equal(noted.feedback, "Keep the old name.");
  for (const other of [issue("attention", { failed_from: "approved" }), issue("attention", { type: "patch", failed_from: "approved", after_closed: "I-7" }), issue("attention", { type: "patch", failed_from: "queued" }), issue("review", { type: "patch" })]) {
    await assert.rejects(() => act(factory(other), other.id, "send_to_build", {}), ActionError);
  }
});

test("a submitted patch refused before triage cannot be sent to a builder", async () => {
  const current = issue("attention", { type: "patch", failed_from: "queued", patch: { id: "p" } });
  await assert.rejects(() => act(factory(current), current.id, "request_changes", { text: "fix it" }), /refused before triage/);
  assert.equal(current.state, "attention");
});

test("a run that settles during cancel still records the comment and requeues", async () => {
  const current = issue("triaging", { runs: [{ run_id: "run-1", def: "triage", status: "running" }] });
  const active = [{ issue: "I-1", run_id: "run-1", role: "agent" }];
  const app = factory(current, {
    active,
    failCancel: () => {
      current.state = "ready";
      current.runs[0].status = "succeeded";
      active.length = 0;
      throw workerError(409, "run already finished");
    },
  });
  await act(app, current.id, "comment", { text: "also cover retries" });
  assert.equal(current.state, "queued");
  assert.equal(current.runs[0].status, "succeeded", "a finished run is not marked cancelled");
  assert.equal(current.thread.at(-1).text, "also cover retries");
  assert.equal(current.history.at(-1).note, "sent back to triage");
  assert.deepEqual(app.logs.filter((line) => !line.startsWith("cancel:")), []);
});

test("a comment that finds the issue now closed keeps the note and does not requeue", async () => {
  for (const state of ["done", "rejected", "split"]) {
    const current = issue("triaging", { runs: [{ run_id: "run-1", def: "triage", status: "running" }] });
    const active = [{ issue: "I-1", run_id: "run-1", role: "agent" }];
    const app = factory(current, {
      active,
      failCancel: () => {
        current.state = state;
        current.runs[0].status = "succeeded";
        active.length = 0;
        throw workerError(409, "run already finished");
      },
    });
    await act(app, current.id, "comment", { text: "also cover retries" });
    assert.equal(current.state, state);
    assert.equal(current.history.length, 0);
    assert.equal(current.thread.at(-1).text, "also cover retries");
    assert.deepEqual(app.logs.filter((line) => !line.startsWith("cancel:")), []);
  }
});

test("a cancel 404 or 409 is already finished for comment, request_changes and reject with dependents", async () => {
  for (const [status, message] of [[404, "run not found"], [409, "already finished"]]) {
    const failCancel = () => { throw workerError(status, message); };
    const noted = issue("building", { runs: [{ run_id: "run-1", status: "running" }] });
    const commented = factory(noted, { active: [{ issue: "I-1", run_id: "run-1", role: "agent" }], failCancel });
    await act(commented, noted.id, "comment", { text: "also cover retries" });
    assert.equal(noted.state, "queued");
    assert.equal(noted.thread.at(-1).text, "also cover retries");

    const reviewed = issue("review", { runs: [{ run_id: "run-1", status: "running" }] });
    await act(factory(reviewed, { active: [{ issue: "I-1", run_id: "run-1", role: "agent" }], failCancel }), reviewed.id, "request_changes", { text: "rename it" });
    assert.equal(reviewed.state, "ready");
    assert.equal(reviewed.thread.at(-1).kind, "requested changes");

    const parent = issue("queued", { runs: [{ run_id: "run-1", status: "running" }] });
    const child = issue("building", { id: "I-2", after: "I-1", runs: [{ run_id: "run-2", status: "running" }] });
    const rejected = factory(parent, {
      active: [{ issue: "I-1", run_id: "run-1", role: "agent" }, { issue: "I-2", run_id: "run-2", role: "agent" }],
      failCancel,
      issues: [parent, child],
    });
    await act(rejected, parent.id, "reject", { text: "out of scope" });
    assert.equal(parent.state, "rejected");
    assert.equal(parent.thread.at(-1).text, "out of scope");
    assert.equal(child.runs[0].status, "cancelled");
    assert.ok(rejected.saved.includes("I-2"));
    assert.equal(child.state, "queued", "a building dependent goes back to triage, not left in flight");
    assert.equal(rejected.store.state.active.length, 0);
  }
});

test("reject persists a dependent's cancelled run and takes it out of flight", async () => {
  const parent = issue("queued");
  const child = issue("triaging", { id: "I-2", after: "I-1", runs: [{ run_id: "run-2", status: "running" }] });
  const app = factory(parent, {
    active: [{ issue: "I-2", run_id: "run-2", role: "agent" }],
    issues: [parent, child],
  });
  await act(app, parent.id, "reject", { text: "out of scope" });
  assert.equal(parent.state, "rejected");
  assert.equal(child.runs[0].status, "cancelled");
  assert.ok(app.saved.includes("I-2"));
  assert.equal(child.state, "queued");
  assert.equal(child.history.at(-1).note, "I-1, which this issue waited for, was rejected: out of scope");
  assert.equal(app.store.state.active.length, 0);
});

test("request_changes after triage finishes records the note and answers 409", async () => {
  const current = issue("review", { runs: [{ run_id: "run-1", status: "running" }] });
  const active = [{ issue: "I-1", run_id: "run-1", role: "agent" }];
  const app = factory(current, {
    active,
    failCancel: () => {
      current.state = "ready";
      active.length = 0;
      throw workerError(409, "run already finished");
    },
  });
  await assert.rejects(() => act(app, current.id, "request_changes", { text: "rename it" }), /Triage just finished; the plan is ready, and your note was added/);
  assert.equal(current.thread.at(-1).text, "rename it");
  assert.equal(current.state, "ready");
});

test("the priority action records one history entry with the old value, the new value and who", async () => {
  const current = issue("queued", { priority: "medium" });
  await act(factory(current), current.id, "priority", { priority: "low" });
  const changes = current.history.filter((entry) => entry.field);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].field, "priority");
  assert.equal(changes[0].from, "medium");
  assert.equal(changes[0].to, "low");
  assert.equal(changes[0].by, "human");
  assert.equal(current.priority, "low");
});

test("setting the same priority adds no history entry", async () => {
  const current = issue("queued", { priority: "medium" });
  await act(factory(current), current.id, "priority", { priority: "medium" });
  assert.equal(current.history.length, 0);
  assert.equal(current.priority, "medium");
});

test("an unexpected cancel error is logged with its stack", async () => {
  const current = issue("building", { runs: [{ run_id: "run-1", status: "running" }] });
  const app = factory(current, {
    active: [{ issue: "I-1", run_id: "run-1", role: "agent" }],
    failCancel: () => { throw Object.assign(new Error("agent worker is down"), { status: 503 }); },
  });
  await assert.rejects(() => act(app, current.id, "comment", { text: "stop" }), /agent worker is down/);
  const line = app.logs.find((text) => text.startsWith("comment I-1:"));
  assert.match(line, /agent worker is down/);
  assert.match(line, /\n +at /);
  assert.equal(current.thread.length, 0, "the note is not recorded when cancel fails");
  assert.equal(current.state, "building");
});

test("an action from the parent is recorded as by the parent, and any other actor is the human", async () => {
  const fromParent = issue("review", { patch: { id: "p", check: "passed" } });
  await act(factory(fromParent), fromParent.id, "approve", { by: "parent" });
  assert.equal(fromParent.state, "approved");
  assert.equal(fromParent.history.at(-1).by, "parent");
  const spoofed = issue("review", { patch: { id: "p", check: "passed" } });
  await act(factory(spoofed), spoofed.id, "approve", { by: "watchdog" });
  assert.equal(spoofed.history.at(-1).by, "human");
});

test("approve with text keeps the note in the thread and still approves", async () => {
  const current = issue("review", { patch: { id: "p", check: "passed" }, feedback: "old" });
  await act(factory(current), current.id, "approve", { text: "ship it" });
  assert.equal(current.state, "approved");
  assert.equal(current.thread.at(-1).kind, "approved");
  assert.equal(current.thread.at(-1).text, "ship it");
  assert.equal(current.feedback, "old", "approve does not change builder feedback");
});

test("approve_plan with text keeps the note and sets builder feedback", async () => {
  const current = issue("plan_review", { plan: "### Goal\nDo it.", feedback: "", thread: [{ by: "human", kind: "requested changes", text: "earlier" }] });
  await act(factory(current), current.id, "approve_plan", { text: "looks good" });
  assert.equal(current.state, "ready");
  assert.equal(current.thread.at(-1).kind, "approved plan");
  assert.equal(current.thread.at(-1).text, "looks good");
  assert.equal(current.feedback, "looks good");
  assert.equal(current.requests_from, current.thread.length, "change requests start after the approval note");
});

test("empty text on approve leaves the thread and feedback as they are", async () => {
  const current = issue("review", { patch: { id: "p", check: "passed" }, feedback: "kept", thread: [] });
  await act(factory(current), current.id, "approve", { text: "  " });
  assert.equal(current.state, "approved");
  assert.equal(current.thread.length, 0);
  assert.equal(current.feedback, "kept");
});
