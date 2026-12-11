// The weekly improvement audit, on the stub workflows: one issue per
// finding, no duplicate on a second run, a workflow proposal, and a schedule
// for it saved disabled (the factory suggests none: it knows no audit by name).
// The digest the real audit mines from the run journals (redaction, repeated
// failures, conflict hot spots, untrusted evidence) is tested in
// server/factory/improvement-digest.test.mjs.

import assert from "node:assert/strict";
import { test } from "node:test";

import { mergeDecision } from "../server/factory/gates.mjs";
import { api, app, useFactory, waitFor } from "./harness.mjs";

useFactory();

async function change(body) {
  const started = await api("/api/schedules", body);
  assert.equal(started.status, 202, JSON.stringify(started.json));
  const record = await waitFor("the schedule to be saved", async () => {
    const state = (await api(`/api/files/saves/${started.json.run_id}`)).json;
    return state.status === "running" ? null : state;
  });
  assert.equal(record.status, "succeeded", record.error);
}

async function runNow(id) {
  const before = (await api("/api/schedules")).json.schedules.find((schedule) => schedule.id === id).last?.run_id;
  const started = await api(`/api/schedules/${id}/run`, {});
  assert.equal(started.status, 202, JSON.stringify(started.json));
  return waitFor(`schedule ${id} to finish`, async () => {
    const schedule = (await api("/api/schedules")).json.schedules.find((entry) => entry.id === id);
    return !schedule.running && schedule.last && schedule.last.run_id !== before ? schedule.last : null;
  }, 120000);
}

test("the improvement audit files each finding once, and its schedule saves disabled", async () => {
  await api("/api/pause", { paused: true });
  const { suggestions } = (await api("/api/schedules")).json;
  assert.ok(!suggestions.some((entry) => entry.def === "improvement_audit"), "the factory suggests no audit");
  await change({
    id: "improvement-audit", title: "Improvement audit every week", cron: "0 4 * * 1",
    def: "improvement_audit", args: { budget: "8", window: "7" }, enabled: false,
  });
  const saved = (await api("/api/schedules")).json.schedules.find((entry) => entry.id === "improvement-audit");
  assert.equal(saved.enabled, false);
  assert.deepEqual(saved.args, { budget: "8", window: "7" });

  const first = await runNow("improvement-audit");
  assert.equal(first.status, "succeeded", first.summary);
  assert.equal(first.findings, 3);
  assert.equal(first.filed, 3);
  const second = await runNow("improvement-audit");
  assert.equal(second.status, "succeeded", second.summary);
  assert.equal(second.filed, 0);

  const cards = (await api("/api/issues")).json.issues.filter((issue) => issue.source === "audit:improvement");
  assert.equal(cards.length, 3);
  const issues = [];
  for (const card of cards) issues.push((await api(`/api/issues/${card.id}`)).json);
  const proposal = issues.find((issue) => issue.type === "flows");
  assert.equal(proposal.state, "ready");
  assert.equal(proposal.safety, 1);
  const decision = mergeDecision(app.factory, proposal, { paths: ["src/app.js"], lines: 2 });
  assert.equal(decision.auto, false);
  assert.match(decision.reasons.join(" "), /workflow edits always need a human/);

  await api("/api/pause", { paused: false });
});
