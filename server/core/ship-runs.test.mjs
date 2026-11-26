// Ship journals are redacted and do not accumulate. A run still being written
// is left untouched, and a symlink is never followed.

import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { retainShipRuns } from "./ship-runs.mjs";

const SHORT = "s3cr";
const SECRET = "ship-secret-9f3a2c1b";
const DAY = 24 * 60 * 60 * 1000;

function plant(dir, date, name, { status = "succeeded", end = true, body = `used ${SECRET} and ${SHORT}` } = {}) {
  const run = join(dir, date, name);
  mkdirSync(run, { recursive: true });
  const journal = `${JSON.stringify({ type: "RUN_START", run_id: name })}\n${body}\n${end ? `${JSON.stringify({ type: "RUN_END" })}\n` : ""}`;
  writeFileSync(join(run, "run_summary.jsonl"), journal);
  writeFileSync(join(run, "run.json"), JSON.stringify({ run_id: name, status }));
  writeFileSync(join(run, "000001-deploy.out"), `stdout ${SECRET}\n`);
  return run;
}

function age(path, days) {
  const when = new Date(Date.now() - days * DAY);
  utimesSync(path, when, when);
  for (const name of ["run.json", "run_summary.jsonl", "000001-deploy.out"]) {
    const file = join(path, name);
    if (existsSync(file)) utimesSync(file, when, when);
  }
}

test("a finished ship run is redacted, including a short value and a capture file", () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-ship-runs-"));
  const run = plant(dir, "2026-11-20", "10-00-00-factory.jh");
  const { redacted, removed } = retainShipRuns(dir, { values: [SECRET, SHORT], days: 14 });
  assert.equal(removed, 0);
  assert.ok(redacted >= 2);
  const journal = readFileSync(join(run, "run_summary.jsonl"), "utf8");
  const capture = readFileSync(join(run, "000001-deploy.out"), "utf8");
  assert.equal(journal.includes(SECRET), false);
  assert.equal(journal.includes(SHORT), false);
  assert.equal(capture.includes(SECRET), false);
  assert.match(journal, /\[redacted\]/);
  assert.ok(existsSync(run));
});

test("a ship run older than the retention age is removed, and a live one is not touched", () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-ship-runs-age-"));
  const old = plant(dir, "2026-01-01", "10-00-00-factory.jh");
  age(old, 30);
  const live = plant(dir, "2026-11-25", "11-00-00-factory.jh", { status: "running", end: false, body: `still ${SECRET}` });
  const idle = plant(dir, "2026-01-02", "12-00-00-factory.jh", { status: "running", end: false, body: `crashed ${SECRET}` });
  age(idle, 30);
  const outside = join(dir, "outside.txt");
  writeFileSync(outside, SECRET);
  symlinkSync(outside, join(live, "linked"));

  const { removed } = retainShipRuns(dir, { values: [SECRET, SHORT], now: Date.now(), days: 14 });
  assert.equal(removed, 2, "the old finished run and the idle crashed run go");
  assert.equal(existsSync(old), false);
  assert.equal(existsSync(idle), false);
  assert.equal(existsSync(join(dir, "2026-01-01")), false, "an emptied date directory goes");
  const liveText = readFileSync(join(live, "run_summary.jsonl"), "utf8");
  assert.ok(liveText.includes(SECRET), "a run still being written keeps its file");
  assert.equal(readFileSync(outside, "utf8"), SECRET, "a symlink is not followed");
  assert.ok(lstatSync(join(live, "linked")).isSymbolicLink());
});
