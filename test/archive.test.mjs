// The run archive through the real factory: the archive exists from the
// start, an old run moves there and opens through the API marked archived,
// also once its day is compressed, the move is one Activity entry, and an
// id found nowhere is a plain not-found.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { api, app, useFactory } from "./harness.mjs";

useFactory();

const KEY = "2026-01-01~10-00-00-factory.jh";

function seedOldRun(date = "2026-01-01", { bytes = 0 } = {}) {
  const dir = join(app.config.runsDir, date, "10-00-00-factory.jh");
  mkdirSync(join(dir, "artifacts"), { recursive: true });
  const events = [
    { type: "RUN_START", run_id: "archived-run-1", def: "docs_parity", source: "factory.jh", ts: "2026-01-01T10:00:00Z" },
    { type: "STEP_END", id: "s1", seq: 1, depth: 0, kind: "def", name: "docs_parity", status: 0, ts: "2026-01-01T10:01:00Z" },
    { type: "RUN_END", ts: "2026-01-01T10:01:00Z" },
  ];
  writeFileSync(join(dir, "run_summary.jsonl"), `${events.map((event) => JSON.stringify(event)).join("\n")}\n`);
  writeFileSync(join(dir, "run.json"), JSON.stringify({ run_id: "archived-run-1", def: "docs_parity", status: "succeeded" }));
  writeFileSync(join(dir, "artifacts", "report.md"), "# Report\n");
  // Sparse: counted at its full size, but takes no disk.
  if (bytes) {
    writeFileSync(join(dir, "artifacts", "big.bin"), "");
    truncateSync(join(dir, "artifacts", "big.bin"), bytes);
  }
  const old = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
  for (const file of ["run_summary.jsonl", "run.json", ""]) utimesSync(join(dir, file), old, old);
}

test("an archived run opens through the API marked archived; an unknown one is not found", async () => {
  assert.ok(existsSync(join(app.config.archiveDir, "runs")), "made at start, before the workers");
  seedOldRun();
  const moved = await app.factory.archiveRuns();
  assert.equal(moved.count, 1);
  assert.equal(existsSync(join(app.config.runsDir, "2026-01-01")), false);

  const run = await api(`/api/runs/${encodeURIComponent(KEY)}`);
  assert.equal(run.status, 200);
  assert.equal(run.json.archived, true);
  assert.equal(run.json.def, "docs_parity");
  assert.equal((await api("/api/runs/by-id/archived-run-1")).json.key, KEY);
  const artifact = await api(`/api/runs/${encodeURIComponent(KEY)}/artifacts/report.md`);
  assert.equal(artifact.json, "# Report\n");

  const activity = (await api("/api/activity")).json.events;
  assert.ok(activity.some((event) => /^archived 1 run older than 14 days, \d+ bytes$/.test(event.text)));

  const missing = await api(`/api/runs/${encodeURIComponent("2026-01-01~nowhere")}`);
  assert.equal(missing.status, 404);
  assert.equal((await api("/api/runs/by-id/no-such-run")).status, 404);

  // Over the cap its day is compressed; the run still opens.
  app.config.retention = { ...app.config.retention, maxBytes: 1 };
  assert.deepEqual((await app.factory.shrinkArchive()).map((step) => step.kind), ["compress"]);
  assert.ok(existsSync(join(app.config.archiveDir, "runs", "2026-01-01.tar.gz")));
  const packed = await api(`/api/runs/${encodeURIComponent(KEY)}`);
  assert.equal(packed.status, 200);
  assert.equal(packed.json.archived, true);
  assert.equal(packed.json.steps.length, 1);

  // A name that tar could take for an option is refused before tar runs.
  const hostile = await api(`/api/runs/${encodeURIComponent("2026-01-01~--to-command=sh")}`);
  assert.equal(hostile.status, 404);
});

test("the Activity entry gives a large move in GB", async () => {
  seedOldRun("2026-01-05", { bytes: Math.round(3.2 * 1024 ** 3) });
  assert.equal((await app.factory.archiveRuns()).count, 1);
  const activity = (await api("/api/activity")).json.events;
  assert.ok(activity.some((event) => event.text === "archived 1 run older than 14 days, 3.2 GB"));
});
