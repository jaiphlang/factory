// Old ledger rows for retired stages (rebase, land, reviewed) are ignored.
import test from "node:test";
import assert from "node:assert/strict";
import { buildStats } from "../server/core/stats.mjs";

const now = Date.parse("2026-01-02T00:00:00Z");
const at = (m) => new Date(now - 3600000 + m * 60000).toISOString();

test("old rebase, land and reviewed rows produce no rows", () => {
  const runs = [
    { run_id: "a", def: "build", status: "running", at: at(0) },
    { run_id: "a", def: "build", status: "succeeded", at: at(5) },
    { run_id: "b", def: "land_merge", status: "running", at: at(0) },
    { run_id: "b", def: "land_merge", status: "succeeded", at: at(5) },
    { run_id: "c", def: "validate_landed", status: "succeeded", at: at(5) },
    { run_id: "d", def: "x", status: "succeeded", at: at(5) },
  ];
  const dispatch = [{ run_id: "c", stage: "rebase" }, { run_id: "d", stage: "land" }];
  const history = [
    { issue: "1", at: at(0), to: "queued", note: "" },
    { issue: "1", at: at(10), to: "reviewed", note: "" },
    { issue: "1", at: at(20), to: "done", note: "" },
  ];
  const stats = buildStats({ runs, dispatch, history }, { now, hours: 24 });
  assert.deepEqual(stats.runs.map((r) => r.stage), ["build"]);
  assert.deepEqual(stats.e2e.rows.map((r) => r.key), ["filed", "queued"]);
});
