// When a run last printed: its step captures, without the def's copy, read
// from disk, and the times the watchdog and the doctor compare.

import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { RunsReader } from "../workspace/index.mjs";
import { forgetOutput, lastOutput, printedSince } from "./liveness.mjs";

const T0 = Date.parse("2026-11-24T10:00:00Z");
const MINUTE = 60000;

function run() {
  const dir = mkdtempSync(join(tmpdir(), "liveness-runs-"));
  const path = join(dir, "2026-11-24", "10-00-00-factory.jh");
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "run_summary.jsonl"), `${JSON.stringify({ type: "RUN_START", def: "build", source: "factory.jh", ts: "2026-11-24T10:00:00Z", run_id: "run-1" })}\n`);
  const write = (name, text, minutes) => {
    appendFileSync(join(path, name), text);
    utimesSync(join(path, name), (T0 + minutes * MINUTE) / 1000, (T0 + minutes * MINUTE) / 1000);
  };
  return { runs: new RunsReader(dir), write };
}

test("a run's output is its prompt and script captures, not the def's copy of them", () => {
  const { runs, write } = run();
  const key = runs.keyForRunId("run-1");
  assert.deepEqual(runs.output(key), { bytes: 0, at: 0 });
  write("000002-script__setup.out", "ok\n", 1);
  write("000003-prompt__prompt.err", "warn\n", 2);
  write("000001-def__main.out", "a mirror of everything\n", 9);
  assert.deepEqual(runs.output(key), { bytes: 8, at: T0 + 2 * MINUTE });
  assert.equal(runs.output("2026-11-24~missing"), null);
});

test("output counts as printed at its file time, then when its size changes", () => {
  const { runs, write } = run();
  const factory = { runs };
  write("000003-prompt__prompt.out", "one\n", 1);
  assert.equal(lastOutput(factory, "run-1", T0 + 5 * MINUTE), T0 + MINUTE, "first look: the file's time");
  write("000003-prompt__prompt.out", "two\n", 1);
  assert.equal(lastOutput(factory, "run-1", T0 + 6 * MINUTE), T0 + 6 * MINUTE, "grown since the last look, whatever its time");
  assert.equal(printedSince(factory, "run-1", T0 + 5 * MINUTE, T0 + 7 * MINUTE), true);
  assert.equal(printedSince(factory, "run-1", T0 + 6.5 * MINUTE, T0 + 8 * MINUTE), false);
  assert.equal(lastOutput(factory, "unknown-run", T0), null, "no journal, nothing known");

  forgetOutput(factory, new Set());
  write("000003-prompt__prompt.out", "three\n", 60);
  assert.equal(lastOutput(factory, "run-1", T0 + 10 * MINUTE), T0 + 10 * MINUTE, "a file time ahead of the clock counts as now");
});

test("what a nested run under the same id prints does not count for the dispatched run, which the doctor asks about", () => {
  const { runs, write } = run();
  write("000003-prompt__prompt.out", "one\n", 1);
  const nested = join(runs.dir, "2026-11-24", "10-30-00-main.jh");
  mkdirSync(nested, { recursive: true });
  writeFileSync(join(nested, "run_summary.jsonl"), `${JSON.stringify({ type: "RUN_START", def: "main", source: "main.jh", ts: "2026-11-24T10:30:00Z", run_id: "run-1" })}\n`);
  writeFileSync(join(nested, "000002-script__test.out"), "busy\n");
  utimesSync(join(nested, "000002-script__test.out"), (T0 + 30 * MINUTE) / 1000, (T0 + 30 * MINUTE) / 1000);
  const factory = { runs, store: { state: { active: [{ run_id: "run-1", def: "build" }] } } };
  assert.equal(lastOutput(factory, "run-1", T0 + 31 * MINUTE), T0 + MINUTE);
  assert.equal(printedSince(factory, "run-1", T0 + 29 * MINUTE, T0 + 31 * MINUTE), false);
});
