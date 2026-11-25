import assert from "node:assert/strict";
import { test } from "node:test";

import { ActionError } from "../core/errors.mjs";
import { act } from "./actions.mjs";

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

function factory(current, { active = [] } = {}) {
  const cancelled = [];
  return {
    cancelled,
    store: {
      getIssue: (id) => (id === current.id ? current : null),
      say(target, by, kind, text) {
        target.thread.push({ by, kind, text });
      },
      transition(target, to, by, note) {
        target.history.push({ from: target.state, to, by, note });
        target.state = to;
      },
      removeActive(runId) {
        this.state.active = this.state.active.filter((entry) => entry.run_id !== runId);
      },
      state: { active },
    },
    workers: {
      byRun: (entry) => ({
        cancel: async (runId) => {
          cancelled.push({ role: entry.role, runId });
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
  assert.deepEqual(current.thread.at(-1), { by: "human", kind: "comment", text: "please also handle retries" });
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

test("a note on a closed issue stays put", async () => {
  for (const state of ["done", "rejected", "reverted", "split"]) {
    const current = issue(state);
    await comment(current);
    assert.equal(current.state, state);
    assert.equal(current.history.length, 0);
    assert.equal(current.thread.at(-1).kind, "comment");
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

test("a note on a finished delegated issue keeps the record", async () => {
  const record = { child: "web", issue: "I-9", state: "done", error: "" };
  const current = issue("done", { delegated: record });
  await comment(current, "thanks");
  assert.equal(current.state, "done");
  assert.equal(current.delegated, record);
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

test("an approved plan sends a submitted patch past the build", async () => {
  const current = issue("plan_review", { type: "patch", plan: "### Goal\nAdd it." });
  await act(factory(current), current.id, "approve_plan", {});
  assert.equal(current.state, "built");
  assert.match(current.history.at(-1).note, /skips the build/);
});

test("Send to build takes a submitted patch the merge step failed, and nothing else", async () => {
  const failed = () => issue("attention", { type: "patch", failed_from: "reviewed", error: "The check command failed once the submitted patch was replayed.", patch: { id: "p" } });
  const current = failed();
  await act(factory(current), current.id, "send_to_build", {});
  assert.equal(current.state, "ready");
  assert.match(current.feedback, /check command failed/, "without a note the failure is the builder's feedback");
  assert.equal(current.error, "");
  const noted = failed();
  await act(factory(noted), noted.id, "send_to_build", { text: "Keep the old name." });
  assert.equal(noted.feedback, "Keep the old name.");
  for (const other of [issue("attention", { failed_from: "reviewed" }), issue("attention", { type: "patch", failed_from: "reviewed", after_closed: "I-7" }), issue("attention", { type: "patch", failed_from: "queued" }), issue("review", { type: "patch" })]) {
    await assert.rejects(() => act(factory(other), other.id, "send_to_build", {}), ActionError);
  }
});

test("a submitted patch refused before triage cannot be sent to a builder", async () => {
  const current = issue("attention", { type: "patch", failed_from: "queued", patch: { id: "p" } });
  await assert.rejects(() => act(factory(current), current.id, "request_changes", { text: "fix it" }), /refused before triage/);
  assert.equal(current.state, "attention");
});
