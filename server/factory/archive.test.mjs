// The archive's keep set and its Activity entry: runs in flight, runs of
// open issues and each schedule's last run stay; a move that moved
// something is one sentence in Activity, and a move of nothing is silent.

import assert from "node:assert/strict";
import { test } from "node:test";

import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { shipRunsDir } from "../core/ship-env.mjs";
import { RunsReader } from "../workspace/index.mjs";
import { archiveRuns, keptRunIds, shrinkArchive } from "./archive.mjs";
import { updateInPlace } from "../core/recipe.mjs";

const DAY = 24 * 60 * 60 * 1000;

function fake(runs, { issues = [], active = [], dispatched = [], schedules = {}, retention = { days: 14, maxBytes: null, allowDelete: false } } = {}) {
  const logged = [];
  return {
    logged,
    config: { retention },
    runs,
    log: () => {},
    store: {
      update(ref, recipe, options) { const target = updateInPlace((id) => this.getIssue?.(id), ref, recipe, options); this.saveIssue?.(target); return target; },
      draft(ref) { return typeof ref === "string" ? this.getIssue?.(ref) : ref; },
      state: { active, schedules },
      listIssues: () => issues,
      dispatches: () => dispatched,
      logDispatch: (entry) => logged.push(entry),
    },
  };
}

function seed(runsDir, name, runId) {
  const dir = join(runsDir, "2026-01-01", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "run_summary.jsonl"), `${JSON.stringify({ type: "RUN_START", run_id: runId, def: "build", source: "factory.jh", ts: "2026-01-01T00:00:00Z" })}\n${JSON.stringify({ type: "RUN_END" })}\n`);
  writeFileSync(join(dir, "run.json"), JSON.stringify({ run_id: runId, def: "build", status: "succeeded" }));
  const old = new Date(Date.now() - 30 * DAY);
  for (const file of ["run_summary.jsonl", "run.json", ""]) utimesSync(join(dir, file), old, old);
}

test("runs in flight, of open issues, and each schedule's last run are kept", () => {
  const keep = keptRunIds(fake(null, {
    active: [{ run_id: "flight" }],
    issues: [{ state: "review", runs: [{ run_id: "open-1" }] }, { state: "done", runs: [{ run_id: "closed-1" }] }],
    dispatched: [{ schedule: "docs", run_id: "docs-1" }, { schedule: "docs", run_id: "docs-2" }, { schedule: "", run_id: "plain" }],
    schedules: { lint: { last: { run_id: "lint-9" } } },
  }));
  assert.deepEqual([...keep].sort(), ["docs-2", "flight", "lint-9", "open-1"]);
});

test("a move that moved something is one Activity entry; nothing moved, nothing said", async () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-archive-topic-"));
  const runsDir = join(dir, "runs");
  const runs = new RunsReader(runsDir, { archiveDir: join(dir, "archive"), cacheDir: join(dir, "open") });
  seed(runsDir, "10-00-00-factory.jh", "old-1");
  seed(runsDir, "11-00-00-factory.jh", "old-2");
  seed(runsDir, "12-00-00-factory.jh", "kept");
  const factory = fake(runs, { issues: [{ state: "ready", runs: [{ run_id: "kept" }] }] });

  const moved = await archiveRuns(factory);
  assert.equal(moved.count, 2);
  assert.equal(factory.logged.length, 1);
  assert.equal(factory.logged[0].kind, "archive");
  assert.match(factory.logged[0].note, /^archived 2 runs older than 14 days, \d+ bytes$/);
  assert.equal(runs.summarize("2026-01-01~10-00-00-factory.jh").archived, true);
  assert.equal(runs.summarize("2026-01-01~12-00-00-factory.jh").archived, undefined);

  await archiveRuns(factory);
  assert.equal(factory.logged.length, 1, "silent when nothing moved");
  assert.deepEqual(await shrinkArchive(factory), [], "no cap: nothing to do");
});

test("deleting is announced in Activity, and happens only with run_archive_delete", async () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-archive-delete-"));
  const runsDir = join(dir, "runs");
  const runs = new RunsReader(runsDir, { archiveDir: join(dir, "archive"), cacheDir: join(dir, "open") });
  seed(runsDir, "10-00-00-factory.jh", "old-1");
  const capped = fake(runs, { retention: { days: 14, maxBytes: 1, allowDelete: false } });
  await archiveRuns(capped);
  assert.deepEqual((await shrinkArchive(capped)).map((step) => step.kind), ["compress"]);
  assert.equal(capped.logged.length, 1, "compressing is not an Activity entry");
  const deleting = fake(runs, { retention: { days: 14, maxBytes: 1, allowDelete: true } });
  assert.deepEqual((await shrinkArchive(deleting)).map((step) => step.kind), ["delete"]);
  assert.match(deleting.logged[0].note, /^deleted the archived runs of 2026-01-01: .*run_archive_delete is on$/);
});

test("the archive pass redacts ship runs and removes those past the retention age", async () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-ship-archive-"));
  const secret = "ship-secret-9f3a2c1b";
  const runsDir = join(dir, "runs");
  const runs = new RunsReader(runsDir, { archiveDir: join(dir, "archive"), cacheDir: join(dir, "open") });
  const old = join(shipRunsDir(dir), "2026-01-01", "10-00-00-factory.jh");
  const kept = join(shipRunsDir(dir), "2026-11-20", "10-00-00-factory.jh");
  for (const run of [old, kept]) {
    mkdirSync(run, { recursive: true });
    writeFileSync(join(run, "run.json"), JSON.stringify({ status: "succeeded" }));
    writeFileSync(join(run, "run_summary.jsonl"), `token ${secret}\n`);
  }
  const when = new Date(Date.now() - 30 * DAY);
  for (const file of [old, join(old, "run.json"), join(old, "run_summary.jsonl")]) utimesSync(file, when, when);
  const factory = fake(runs, { retention: { days: 14, maxBytes: null, allowDelete: false } });
  factory.config.stateDir = dir;
  factory.config.shipSecrets = [secret];
  await archiveRuns(factory);
  assert.equal(existsSync(old), false);
  const journal = readFileSync(join(kept, "run_summary.jsonl"), "utf8");
  assert.equal(journal.includes(secret), false);
  assert.match(journal, /\[redacted\]/);
});
