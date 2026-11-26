// A run id can name several run directories: an agent's nested `jaiph run`
// inherits the id of the run it works in. The lookup by id finds the run
// the factory dispatched, whatever was read before it.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { RunsReader } from "./runs.mjs";

// A run directory with its RUN_START and, when given, a changes.patch.
function seedRun(runsDir, { date = "2026-11-24", time, source, def, runId, patch = "" }) {
  const dir = join(runsDir, date, `${time}-${source}`);
  mkdirSync(join(dir, "artifacts"), { recursive: true });
  const ts = `${date}T${time.replaceAll("-", ":")}Z`;
  writeFileSync(join(dir, "run_summary.jsonl"), `${JSON.stringify({ type: "RUN_START", def, source, ts, run_id: runId })}\n`);
  if (patch) writeFileSync(join(dir, "artifacts", "changes.patch"), patch);
  return `${date}~${time}-${source}`;
}

// The build the factory dispatched, then two nested `jaiph run`s of the
// agent's under the same id.
function nested() {
  const dir = mkdtempSync(join(tmpdir(), "runs-nested-"));
  const dispatched = seedRun(dir, { time: "10-00-00", source: "factory.jh", def: "build", runId: "run-1", patch: "the build's patch" });
  const first = seedRun(dir, { time: "10-20-00", source: "main.jh", def: "main", runId: "run-1" });
  const second = seedRun(dir, { time: "10-40-00", source: "main.jh", def: "main", runId: "run-1" });
  return { dir, dispatched, first, second };
}

test("the dispatched factory.jh run wins over later nested runs with its id", () => {
  const { dir, dispatched } = nested();
  assert.equal(new RunsReader(dir).keyForRunId("run-1", { def: "build" }), dispatched);
  assert.equal(new RunsReader(dir).keyForRunId("run-1"), dispatched, "by id only, the served entry still wins");
});

test("a nested run read first, as the run list does, does not replace the dispatched one", () => {
  const { dir, dispatched, second } = nested();
  const runs = new RunsReader(dir);
  assert.equal(runs.summarize(second).run_id, "run-1");
  assert.equal(runs.keyForRunId("run-1", { def: "build" }), dispatched);
  seedRun(dir, { time: "10-50-00", source: "main.jh", def: "main", runId: "run-1" });
  assert.equal(runs.keyForRunId("run-1", { def: "build" }), dispatched, "a nested run that starts later does not either");
});

test("among the served entry's runs the dispatched def wins", () => {
  const dir = mkdtempSync(join(tmpdir(), "runs-def-"));
  seedRun(dir, { time: "09-00-00", source: "factory.jh", def: "triage", runId: "run-2" });
  const build = seedRun(dir, { time: "10-00-00", source: "factory.jh", def: "build", runId: "run-2" });
  assert.equal(new RunsReader(dir).keyForRunId("run-2", { def: "build" }), build);
});

test("without a run of the served entry, the earliest RUN_START wins", () => {
  const dir = mkdtempSync(join(tmpdir(), "runs-earliest-"));
  seedRun(dir, { time: "10-40-00", source: "main.jh", def: "main", runId: "run-3" });
  const earliest = seedRun(dir, { time: "10-00-00", source: "other.jh", def: "main", runId: "run-3" });
  seedRun(dir, { date: "2026-11-25", time: "08-00-00", source: "main.jh", def: "main", runId: "run-3" });
  assert.equal(new RunsReader(dir).keyForRunId("run-3", { def: "build" }), earliest);
  assert.equal(new RunsReader(dir).keyForRunId("missing"), null);
});

test("a reported directory is read when it holds the run, else the lookup by id", () => {
  const { dir, dispatched, second } = nested();
  const runs = new RunsReader(dir);
  assert.equal(runs.keyOfDir(`/runs/${dispatched.replace("~", "/")}`), dispatched, "the container's path names the same run");
  assert.equal(runs.keyOfDir(join(dir, dispatched.replace("~", "/"))), dispatched);
  assert.equal(runs.keyOfDir(""), null);
  assert.equal(runs.keyOfDir("/runs/not-a-date/x"), null);
  assert.equal(runs.keyForRunId("run-1", { key: dispatched }), dispatched);
  assert.equal(runs.keyForRunId("run-1", { key: second }), second, "the stored directory is taken as it is");
  assert.equal(runs.keyForRunId("run-9", { key: dispatched }), null, "a directory of another run is not");
  assert.equal(runs.keyForRunId("run-1", { key: "2026-11-24~gone", def: "build" }), dispatched);
});
