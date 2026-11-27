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
  app.factory.store.logDispatch({ at: new Date().toISOString(), kind: "watchdog", issue: issue.id, by: "doctor", note: "Dr. Watson killed a hung process of build run 3f2a9c1e." });
  app.factory.store.logDispatch({ at: new Date().toISOString(), kind: "child", by: "x", note: "not health" });
  const { health } = (await api("/api/status")).json;
  assert.equal(health.interventions.length, 1);
  assert.equal(health.interventions[0].issue, issue.id);
  assert.equal(health.interventions[0].by, "doctor");
  assert.match(health.interventions[0].text, /killed a hung process/);
});
