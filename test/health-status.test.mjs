// /api/status carries a health block: the watchdog's findings, its and the
// doctor's last interventions, and why nothing runs; Settings renders it.

import assert from "node:assert/strict";
import { test } from "node:test";

import { app, api, newIssue, useFactory } from "./harness.mjs";

useFactory();

test("the status payload has health findings and recent interventions", async () => {
  const empty = (await api("/api/status")).json.health;
  assert.deepEqual(empty.findings, []);
  assert.deepEqual(empty.interventions, []);
  assert.ok("idle" in empty);
  assert.equal(empty.pause, null);

  const issue = await newIssue("Health shows interventions");
  await app.factory.store.logDispatch({ at: new Date().toISOString(), kind: "watchdog", issue: issue.id, by: "doctor", note: "Dr. Watson killed a hung process of build run 3f2a9c1e." });
  await app.factory.store.logDispatch({ at: new Date().toISOString(), kind: "child", by: "x", note: "not health" });
  const { health } = (await api("/api/status")).json;
  assert.equal(health.interventions.length, 1);
  assert.equal(health.interventions[0].issue, issue.id);
  assert.equal(health.interventions[0].by, "doctor");
  assert.match(health.interventions[0].text, /killed a hung process/);
});

test("interventions carry a level: a budget stop is a warning, the machine's sleep is info", async () => {
  const at = new Date().toISOString();
  await app.factory.store.logDispatch({ at, kind: "watchdog", issue: "", by: "watchdog", note: "The machine was asleep or paused for 52 minutes, so the watchdog resumes later." });
  await app.factory.store.logDispatch({ at, kind: "watchdog", issue: "", by: "watchdog", note: "The build run 3f2a9c1e ran over its 30-minute budget, so the factory stopped it." });
  const { interventions } = (await api("/api/status")).json.health;
  assert.equal(interventions[0].level, "warning");
  assert.equal(interventions.find((entry) => /asleep/.test(entry.text)).level, "info");
  assert.equal((await api("/api/status")).json.last_error_at, "");
});
