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
      byRole: (role) => ({
        cancel: async (runId) => {
          cancelled.push({ role, runId });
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

test("a note on a proposal does not queue it", async () => {
  const current = issue("proposed");
  await comment(current);
  assert.equal(current.state, "proposed");
  assert.equal(current.history.length, 0);
});

test("an empty note is refused", async () => {
  const current = issue("ready");
  await assert.rejects(() => comment(current, "  "), ActionError);
  assert.equal(current.state, "ready");
  assert.equal(current.thread.length, 0);
});
