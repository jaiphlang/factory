// The weekly improvement audit, in demo mode: the digest, one issue per
// finding, no duplicate on a second run, untrusted evidence, a workflow
// proposal, and a schedule for it saved disabled (the factory suggests none:
// it knows no audit by name).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { mergeDecision } from "../server/factory/gates.mjs";
import { api, app, useFactory, waitFor } from "./harness.mjs";

useFactory();

const token = `ghp_${"Abcd1234Efgh5678"}`;

// The audit keeps the last seven days from the clock at run time. Date the
// journals two days before that clock so they stay inside the window.
const seeded = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
const day = seeded.toISOString().slice(0, 10);
const ts = seeded.toISOString().replace(/\.\d{3}Z$/, "Z");

function seedRun(root, name, runId) {
  const dir = join(root, day, name);
  mkdirSync(dir, { recursive: true });
  const events = [
    { type: "RUN_START", run_id: runId, def: "build", source: "factory.jh", ts },
    { type: "STEP_END", id: "s1", depth: 1, kind: "script", name: "run_check", status: 1, elapsed_ms: 40, ts, message: `check failed GITHUB_TOKEN=${token}` },
    { type: "LOG", ts, message: "conflicts in: src/app.js" },
    { type: "STEP_END", id: "root", depth: 0, kind: "def", name: "build", status: 1, elapsed_ms: 80, ts },
  ];
  writeFileSync(join(dir, "run_summary.jsonl"), `${events.map((event) => JSON.stringify(event)).join("\n")}\n`);
}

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
  const outside = app.store.createIssue({ title: "Outside report", body: "A note from elsewhere.", untrusted: "octocat" });
  seedRun(app.config.runsDir, "one", "run-fail-1");
  const packed = join(app.config.archiveDir, "runs");
  seedRun(packed, "two", "run-fail-2");
  execFileSync("tar", ["-czf", join(packed, `${day}.tar.gz`), "-C", packed, day]);
  rmSync(join(packed, day), { recursive: true });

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
  assert.equal(issues.filter((issue) => issue.untrusted === outside.id).length, 1);
  const proposal = issues.find((issue) => issue.type === "flows");
  assert.equal(proposal.state, "ready");
  assert.equal(proposal.risk, 10);
  const decision = mergeDecision(app.factory, proposal, { paths: ["src/app.js"], lines: 2 });
  assert.equal(decision.auto, false);
  assert.match(decision.reasons.join(" "), /workflow edits always need a human/);

  const key = await waitFor("the audit journal", async () => app.runs.keyForRunId(first.run_id));
  const artifact = await api(`/api/runs/${encodeURIComponent(key)}/artifacts/digest.json`);
  assert.equal(artifact.status, 200);
  const text = JSON.stringify(artifact.json);
  assert.equal(text.includes(token), false);
  assert.match(text, /\[redacted\]/);
  const failure = artifact.json.failures.find((item) => /run_check exit 1/.test(item.signature));
  assert.ok(failure.count >= 2, text);
  assert.ok(failure.runs.includes("run-fail-1") && failure.runs.includes("run-fail-2"));
  const hot = artifact.json.conflicts.find((item) => item.file === "src/app.js");
  assert.ok(hot.count >= 2);
  assert.ok(artifact.json.untrusted_issues.includes(outside.id));

  await api("/api/pause", { paused: false });
});
