import assert from "node:assert/strict";
import { test } from "node:test";

import { formatMinutes } from "../../web/lib/time.js";
import { buildStats, e2eStats, quantiles, runStats, stageOf, summary } from "./stats.mjs";

test("inclusive quartiles match Python statistics.quantiles n=4 method inclusive", () => {
  assert.deepEqual(quantiles([]), { q1: null, median: null, q3: null });
  assert.deepEqual(quantiles([12]), { q1: 12, median: 12, q3: 12 });
  assert.deepEqual(quantiles([10, 20]), { q1: 12.5, median: 15, q3: 17.5 });
  assert.deepEqual(quantiles([1, 2, 3]), { q1: 1.5, median: 2, q3: 2.5 });
  assert.deepEqual(quantiles([1, 2, 3, 4]), { q1: 1.75, median: 2.5, q3: 3.25 });
  assert.deepEqual(quantiles([1, 2, 3, 4, 5]), { q1: 2, median: 3, q3: 4 });
  assert.deepEqual(summary([]), { n: 0, min: null, q1: null, median: null, q3: null, max: null });
  assert.deepEqual(summary([4.3]), { n: 1, min: 4.3, q1: 4.3, median: 4.3, q3: 4.3, max: 4.3 });
});

test("the page formats 4.3m, 12m and 13.3h", () => {
  assert.equal(formatMinutes(4.3), "4.3m");
  assert.equal(formatMinutes(12), "12m");
  assert.equal(formatMinutes(13.3 * 60), "13.3h");
  assert.equal(formatMinutes(9.99), "10.0m");
  assert.equal(formatMinutes(10), "10m");
  assert.equal(formatMinutes(119.4), "119m");
  assert.equal(formatMinutes(120), "2.0h");
  assert.equal(formatMinutes(null), "—");
});

test("rebase and check stay on separate rows and a stored merge stage is check", () => {
  assert.equal(stageOf("merge", "review_merge"), "check");
  assert.equal(stageOf("rebase", "check_patch"), "rebase");
  assert.equal(stageOf("check", "check_patch"), "check");
  assert.equal(stageOf("", "review_patch"), "review");
  assert.equal(stageOf("", "review"), "review");
  assert.equal(stageOf("", "integrate"), "check");
  assert.equal(stageOf("rebase", "integrate"), "rebase");
  const now = Date.parse("2026-01-02T12:00:00.000Z");
  const at = (mins) => new Date(now - (60 - mins) * 60000).toISOString();
  const dispatch = [
    { at: at(0), kind: "run", def: "check_patch", run_id: "rebase-1", issue: "I-1", stage: "rebase" },
    { at: at(0), kind: "run", def: "check_patch", run_id: "check-1", issue: "I-1", stage: "check" },
    { at: at(0), kind: "system", def: "review_merge", run_id: "merge-1", issue: "I-2", stage: "merge" }, // stored stage id
    { at: at(0), kind: "run", def: "build", run_id: "build-1", issue: "I-3", stage: "build" },
  ];
  const runs = [
    { at: at(0), issue: "I-1", run_id: "rebase-1", def: "check_patch", status: "running" },
    { at: at(10), issue: "I-1", run_id: "rebase-1", def: "check_patch", status: "succeeded" },
    { at: at(0), issue: "I-1", run_id: "check-1", def: "check_patch", status: "running" },
    { at: at(20), issue: "I-1", run_id: "check-1", def: "check_patch", status: "succeeded" },
    { at: at(0), issue: "I-2", run_id: "merge-1", def: "review_merge", status: "running" },
    { at: at(30), issue: "I-2", run_id: "merge-1", def: "review_merge", status: "succeeded" },
    { at: at(0), issue: "I-3", run_id: "build-1", def: "build", status: "running" },
    { at: at(5), issue: "I-3", run_id: "build-1", def: "build", status: "failed" },
  ];
  const rows = runStats(dispatch, runs, now, 24);
  assert.deepEqual(rows.map((row) => row.stage), ["build", "rebase", "check"]);
  const rebase = rows.find((row) => row.stage === "rebase");
  const check = rows.find((row) => row.stage === "check");
  const build = rows.find((row) => row.stage === "build");
  assert.equal(rebase.n, 1);
  assert.equal(rebase.median, 10);
  assert.equal(check.n, 2);
  assert.deepEqual([check.min, check.max], [20, 30]);
  assert.equal(build.n, 0);
  assert.equal(build.failed, 1);
  assert.equal(build.min, null);
});

const now = Date.parse("2026-01-02T12:00:00.000Z");
const field = (at, issue, from, to) => (
  { at, issue, from, to, by: "human", note: `priority ${from} → ${to}` }
);
const move = (at, issue, from, to) => ({ at, issue, from, to, by: "factory", note: `${from} → ${to}` });

// Four landings in the last 24h. I-1 has a field edit in queued. Nobody enters
// human review. I-3 never waits for the check. Newest 4h block has two landings.
const history = [
  move("2026-01-01T00:00:00.000Z", "I-1", "", "queued"),
  field("2026-01-01T00:30:00.000Z", "I-1", "medium", "high"),
  move("2026-01-01T02:00:00.000Z", "I-1", "queued", "triaging"),
  move("2026-01-01T02:10:00.000Z", "I-1", "triaging", "plan_review"),
  move("2026-01-01T03:10:00.000Z", "I-1", "plan_review", "ready"),
  move("2026-01-01T03:20:00.000Z", "I-1", "ready", "building"),
  move("2026-01-01T05:00:00.000Z", "I-1", "building", "reviewed"),
  move("2026-01-01T06:00:00.000Z", "I-1", "reviewed", "merging"),
  move("2026-01-01T06:30:00.000Z", "I-1", "merging", "approved"),
  move("2026-01-01T07:00:00.000Z", "I-1", "approved", "landing"),
  move("2026-01-02T10:00:00.000Z", "I-1", "landing", "done"),
  move("2026-01-01T08:00:00.000Z", "I-2", "", "queued"),
  move("2026-01-01T08:20:00.000Z", "I-2", "queued", "plan_review"),
  move("2026-01-01T09:20:00.000Z", "I-2", "plan_review", "ready"),
  move("2026-01-01T09:30:00.000Z", "I-2", "ready", "reviewed"),
  move("2026-01-01T10:30:00.000Z", "I-2", "reviewed", "approved"),
  move("2026-01-01T10:40:00.000Z", "I-2", "approved", "landing"),
  move("2026-01-02T06:00:00.000Z", "I-2", "landing", "done"),
  move("2026-01-01T11:00:00.000Z", "I-3", "", "queued"),
  move("2026-01-01T11:10:00.000Z", "I-3", "queued", "ready"),
  move("2026-01-01T11:20:00.000Z", "I-3", "ready", "approved"),
  move("2026-01-01T11:25:00.000Z", "I-3", "approved", "landing"),
  move("2026-01-01T14:00:00.000Z", "I-3", "landing", "done"),
  move("2026-01-02T08:00:00.000Z", "I-4", "", "queued"),
  move("2026-01-02T08:15:00.000Z", "I-4", "queued", "plan_review"),
  move("2026-01-02T08:45:00.000Z", "I-4", "plan_review", "ready"),
  move("2026-01-02T08:50:00.000Z", "I-4", "ready", "reviewed"),
  move("2026-01-02T09:00:00.000Z", "I-4", "reviewed", "approved"),
  move("2026-01-02T09:10:00.000Z", "I-4", "approved", "landing"),
  move("2026-01-02T10:30:00.000Z", "I-4", "landing", "done"),
  move("2026-01-02T11:00:00.000Z", "I-4", "done", "reverted"),
];

test("end-to-end waits survive a field edit, omit unused states, and bucket landings newest first", () => {
  const e2e = e2eStats(history, now, 24);
  assert.equal(e2e.landed, 4);
  assert.deepEqual(e2e.buckets, [2, 1, 0, 0, 0, 1]);
  assert.deepEqual(e2e.rows.map((row) => row.key), ["filed", "queued", "ready", "plan_review", "reviewed", "approved"]);
  assert.equal(e2e.rows.find((row) => row.key === "review"), undefined);
  const queued = e2e.rows.find((row) => row.key === "queued");
  assert.equal(queued.n, 4);
  assert.equal(queued.min, 10);
  assert.equal(queued.max, 120);
  const plan = e2e.rows.find((row) => row.key === "plan_review");
  assert.equal(plan.n, 3);
  const reviewed = e2e.rows.find((row) => row.key === "reviewed");
  assert.equal(reviewed.n, 3);
  const filed = e2e.rows.find((row) => row.key === "filed");
  assert.equal(filed.n, 4);
  const stats = buildStats({ history, runs: [], dispatch: [] }, { now, hours: 24 });
  assert.equal(stats.hours, 24);
  assert.equal(stats.e2e.landed, 4);
});
