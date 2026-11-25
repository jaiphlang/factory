// Old runs move out of the runs directory into the archive, intact, and stay
// readable there; the cap compresses before anything is ever deleted.

import assert from "node:assert/strict";
import { test } from "node:test";

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { sameTree, treeOf } from "./archive-days.mjs";
import { archiveNote, nextArchiveStep, planMoves } from "./retention.mjs";
import { RunsReader } from "./runs.mjs";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "factory-archive-"));
  return { runsDir: join(dir, "runs"), archiveDir: join(dir, "state", "archive"), cacheDir: join(dir, "state", "archive-open") };
}

// A run as jaiph leaves it: journal, record, a step's output, an artifact.
function seedRun(runsDir, date, name, { runId, ageDays, finished = true, status = "succeeded" }) {
  const dir = join(runsDir, date, name);
  mkdirSync(join(dir, "artifacts"), { recursive: true });
  const events = [
    { type: "RUN_START", run_id: runId, def: "build", source: "factory.jh", ts: "2026-01-01T00:00:00Z" },
    { type: "STEP_END", id: "s1", seq: 1, depth: 0, kind: "def", name: "build", status: 0, ts: "2026-01-01T00:01:00Z" },
    ...(finished ? [{ type: "RUN_END", ts: "2026-01-01T00:01:00Z" }] : []),
  ];
  writeFileSync(join(dir, "run_summary.jsonl"), `${events.map((event) => JSON.stringify(event)).join("\n")}\n`);
  if (finished) writeFileSync(join(dir, "run.json"), JSON.stringify({ run_id: runId, def: "build", status, started_at: "2026-01-01T00:00:00Z", ended_at: "2026-01-01T00:01:00Z" }));
  writeFileSync(join(dir, "000001-build.out"), "built\n");
  writeFileSync(join(dir, "artifacts", "changes.patch"), "diff --git a/x b/x\n");
  const when = new Date(NOW - ageDays * DAY);
  for (const file of ["", "run_summary.jsonl", ...(finished ? ["run.json"] : []), "000001-build.out"]) utimesSync(join(dir, file), when, when);
  return dir;
}

const reader = (paths, options = {}) => new RunsReader(paths.runsDir, { archiveDir: paths.archiveDir, cacheDir: paths.cacheDir, ...options });

test("the plan keeps recent, active and linked runs, and moves the rest", () => {
  const runs = [
    { date: "2026-01-01", name: "old", mtimeMs: NOW - 30 * DAY, run_id: "a", finished: true },
    { date: "2026-01-01", name: "recent", mtimeMs: NOW - 2 * DAY, run_id: "b", finished: true },
    { date: "2026-01-01", name: "active", mtimeMs: NOW - 30 * DAY, run_id: "c", finished: false },
    { date: "2026-01-01", name: "linked", mtimeMs: NOW - 30 * DAY, run_id: "d", finished: true },
  ];
  const { move, keep } = planMoves(runs, { now: NOW, days: 14, keep: new Set(["d"]) });
  assert.deepEqual(move.map((run) => run.name), ["old"]);
  assert.deepEqual(keep.map((run) => [run.name, run.why]), [["recent", "recent"], ["active", "active"], ["linked", "linked"]]);
  assert.equal(archiveNote(1800, 14, 3.1 * 1024 ** 3), "archived 1,800 runs older than 14 days, 3.1 GB");
});

test("the cap compresses the oldest days first and deletes only when allowed", () => {
  const days = [{ date: "2026-01-02", bytes: 50, compressed: false }, { date: "2026-01-01", bytes: 60, compressed: false }];
  assert.equal(nextArchiveStep(days, { maxBytes: null, allowDelete: true }), null, "no cap, nothing happens");
  assert.equal(nextArchiveStep(days, { maxBytes: 200, allowDelete: true }), null, "under the cap");
  assert.deepEqual(nextArchiveStep(days, { maxBytes: 100, allowDelete: true }), { kind: "compress", date: "2026-01-01" });
  const packed = days.map((day) => ({ ...day, compressed: true }));
  assert.equal(nextArchiveStep(packed, { maxBytes: 100 }), null, "deleting is never implied by the cap");
  assert.deepEqual(nextArchiveStep(packed, { maxBytes: 100, allowDelete: true }), { kind: "delete", date: "2026-01-01" });
});

test("an old run moves to the archive intact and opens there, marked archived", async () => {
  const paths = scratch();
  const old = seedRun(paths.runsDir, "2026-01-01", "10-00-00-factory.jh", { runId: "run-old", ageDays: 30 });
  const before = await treeOf(old);
  seedRun(paths.runsDir, "2026-01-01", "11-00-00-factory.jh", { runId: "run-linked", ageDays: 30 });
  seedRun(paths.runsDir, "2026-01-01", "12-00-00-factory.jh", { runId: "run-active", ageDays: 30, finished: false });
  seedRun(paths.runsDir, "2026-11-20", "10-00-00-factory.jh", { runId: "run-new", ageDays: 1 });
  const runs = reader(paths);

  const moved = await runs.archive.move({ now: NOW, days: 14, keep: new Set(["run-linked"]) });
  assert.equal(moved.count, 1);
  assert.match(moved.note, /^archived 1 run older than 14 days, \d+ bytes$/);
  const archived = join(paths.archiveDir, "runs", "2026-01-01", "10-00-00-factory.jh");
  assert.ok(sameTree(before, await treeOf(archived)), "same files, same sizes");
  assert.equal(existsSync(old), false);
  assert.deepEqual(readdirSync(join(paths.runsDir, "2026-01-01")).sort(), ["11-00-00-factory.jh", "12-00-00-factory.jh"]);
  assert.ok(existsSync(join(paths.runsDir, "2026-11-20", "10-00-00-factory.jh")));

  const key = "2026-01-01~10-00-00-factory.jh";
  assert.equal(runs.keyForRunId("run-old"), key, "found by its run id through the archive's index");
  const detail = runs.detail(key);
  assert.equal(detail.archived, true);
  assert.equal(detail.status, "succeeded");
  assert.equal(runs.readArtifact(key, "changes.patch"), "diff --git a/x b/x\n");
  assert.equal(runs.summarize("2026-01-01~11-00-00-factory.jh").archived, undefined, "a run in place is not marked");
  assert.equal(runs.summarize("2026-01-01~nowhere"), null);

  assert.equal((await runs.archive.move({ now: NOW, days: 14, keep: new Set(["run-linked"]) })).count, 0, "nothing left to move");
});

test("across filesystems a run is copied, verified, then removed; a copy that fails keeps the source", async () => {
  const paths = scratch();
  const exdev = async () => { throw Object.assign(new Error("cross-device link"), { code: "EXDEV" }); };
  const runs = reader(paths, { rename: exdev });
  const source = seedRun(paths.runsDir, "2026-01-01", "10-00-00-factory.jh", { runId: "run-a", ageDays: 30 });
  const before = await treeOf(source);
  assert.equal((await runs.archive.move({ now: NOW, days: 14 })).count, 1);
  assert.equal(existsSync(source), false);
  assert.ok(sameTree(before, await treeOf(join(paths.archiveDir, "runs", "2026-01-01", "10-00-00-factory.jh"))));

  // A file the copy cannot reproduce: the copy goes, the run stays.
  const odd = seedRun(paths.runsDir, "2026-01-02", "10-00-00-factory.jh", { runId: "run-b", ageDays: 30 });
  execFileSync("mkfifo", [join(odd, "pipe")]);
  utimesSync(odd, new Date(NOW - 30 * DAY), new Date(NOW - 30 * DAY));
  const fifoBefore = await treeOf(odd);
  const logged = [];
  const failing = reader(paths, { rename: exdev, log: (line) => logged.push(line) });
  assert.equal((await failing.archive.move({ now: NOW, days: 14 })).count, 0);
  assert.ok(sameTree(fifoBefore, await treeOf(odd)), "the source is untouched");
  assert.equal(existsSync(join(paths.archiveDir, "runs", "2026-01-02", "10-00-00-factory.jh")), false);
  assert.match(logged.join("\n"), /could not archive run 2026-01-02\/10-00-00-factory.jh: .*it stays in place/);
  assert.equal(sameTree(new Map([["a", "f:1"]]), new Map([["a", "f:2"]])), false, "a size that differs fails the check");
});

test("a missing runs directory, symlinks, and runs that vanish are tolerated", async () => {
  const paths = scratch();
  const runs = reader(paths);
  assert.deepEqual(await runs.archive.move({ now: NOW, days: 14 }), { count: 0, bytes: 0, note: "archived 0 runs older than 14 days, 0 bytes" });
  assert.ok(existsSync(join(paths.archiveDir, "runs")), "the archive exists for the container to mount");

  // A run reached through a symlink, and a date directory that is one: neither moves.
  const elsewhere = mkdtempSync(join(tmpdir(), "factory-elsewhere-"));
  const outside = seedRun(elsewhere, "2026-01-01", "10-00-00-factory.jh", { runId: "run-out", ageDays: 30 });
  mkdirSync(join(paths.runsDir, "2026-01-03"), { recursive: true });
  symlinkSync(outside, join(paths.runsDir, "2026-01-03", "10-00-00-factory.jh"));
  symlinkSync(join(elsewhere, "2026-01-01"), join(paths.runsDir, "2026-01-01"));
  assert.equal((await runs.archive.move({ now: NOW, days: 14 })).count, 0);
  assert.ok(existsSync(join(outside, "run_summary.jsonl")));

  // A run that is gone by the time it is moved is skipped.
  seedRun(paths.runsDir, "2026-01-04", "10-00-00-factory.jh", { runId: "run-gone", ageDays: 30 });
  const gone = reader(paths, { rename: async () => { throw Object.assign(new Error("gone"), { code: "ENOENT" }); } });
  assert.equal((await gone.archive.move({ now: NOW, days: 14 })).count, 0);
});

test("over the cap the oldest days are compressed, stay readable, and are deleted only when allowed", async () => {
  const paths = scratch();
  const runs = reader(paths);
  seedRun(paths.runsDir, "2026-01-01", "10-00-00-factory.jh", { runId: "run-1", ageDays: 40 });
  seedRun(paths.runsDir, "2026-01-02", "10-00-00-factory.jh", { runId: "run-2", ageDays: 39 });
  await runs.archive.move({ now: NOW, days: 14 });

  assert.deepEqual(await runs.archive.shrink({ maxBytes: null, allowDelete: true }), [], "no cap: nothing is read or changed");
  assert.equal(runs.archive.sizes.size, 0, "without a cap the archive is never walked");
  assert.deepEqual(await runs.archive.shrink({ maxBytes: 1024 ** 3 }), [], "under the cap");

  const steps = await runs.archive.shrink({ maxBytes: 1 });
  assert.deepEqual(steps, [{ kind: "compress", date: "2026-01-01" }, { kind: "compress", date: "2026-01-02" }], "compressed, oldest first, and nothing deleted");
  const root = join(paths.archiveDir, "runs");
  assert.deepEqual(readdirSync(root).sort(), ["2026-01-01.tar.gz", "2026-01-02.tar.gz"]);

  // A compressed run: summarized from the index, opened on demand.
  const key = "2026-01-01~10-00-00-factory.jh";
  assert.equal(runs.keyForRunId("run-1"), key);
  assert.deepEqual([runs.summarize(key).archived, runs.summarize(key).compressed, runs.summarize(key).status], [true, true, "succeeded"]);
  assert.equal(runs.detail(key), null, "not unpacked yet");
  await runs.ready(key);
  assert.equal(runs.detail(key).archived, true);
  assert.equal(readFileSync(join(runs.resolve(key), "000001-build.out"), "utf8"), "built\n");

  // A name is never read as a tar option, and a key that could be is refused.
  const marker = join(paths.cacheDir, "..", "ran");
  assert.equal(await runs.archive.open("2026-01-01", `--to-command=touch ${marker}`), null);
  assert.equal(existsSync(marker), false);
  assert.equal(runs.parse("2026-01-01~--to-command=sh"), null);

  // A run of a compressed day archived later joins that day's one tarball.
  seedRun(paths.runsDir, "2026-01-01", "11-00-00-factory.jh", { runId: "run-3", ageDays: 38 });
  await runs.archive.move({ now: NOW, days: 14 });
  await runs.archive.clearCache();
  await runs.archive.shrink({ maxBytes: 1 });
  const listed = execFileSync("tar", ["-tzf", join(root, "2026-01-01.tar.gz")], { encoding: "utf8" });
  assert.match(listed, /2026-01-01\/10-00-00-factory.jh\/run.json/);
  assert.match(listed, /2026-01-01\/11-00-00-factory.jh\/run.json/);

  const deleted = await runs.archive.shrink({ maxBytes: 1, allowDelete: true });
  assert.deepEqual(deleted.map((step) => step.kind), ["delete", "delete"]);
  assert.deepEqual(readdirSync(root), []);
  await runs.archive.clearCache();
  await runs.ready(key);
  assert.equal(runs.detail(key), null, "a deleted run is simply not found");
});
