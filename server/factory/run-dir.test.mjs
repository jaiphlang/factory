// Settling reads the run the factory dispatched, not a nested `jaiph run`
// of its agent that wrote a journal under the same run id: by the directory
// the worker reported, kept on the active entry, else by the lookup by id.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { RunsReader } from "../workspace/index.mjs";
import { Factory } from "./index.mjs";
import { updateInPlace } from "../core/recipe.mjs";

const POLICY = { risk_threshold: 3, auto_land: "off", auto_land_max_lines: 200, sensitive_paths: [], max_review_fixes: 2, min_confidence: 7, min_quality: 7, rebuild_below_quality: 5 };
const patchOf = (file) => `diff --git a/${file} b/${file}\nindex 1..2 100644\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-a\n+b\n`;

function seedRun(runsDir, { time, source, def, runId, patch = "" }) {
  const dir = join(runsDir, "2026-11-24", `${time}-${source}`);
  mkdirSync(join(dir, "artifacts"), { recursive: true });
  writeFileSync(join(dir, "run_summary.jsonl"), `${JSON.stringify({ type: "RUN_START", def, source, ts: `2026-11-24T${time.replaceAll("-", ":")}Z`, run_id: runId })}\n`);
  if (patch) writeFileSync(join(dir, "artifacts", "changes.patch"), patch);
  return `2026-11-24~${time}-${source}`;
}

// A building issue whose run `run-1` finishes with `run` as the worker's record.
function building(runsDir, entry, run) {
  const issue = { id: "I-1", type: "change", state: "building", risk: 4, thread: [], history: [], runs: [{ run_id: "run-1", def: "build" }] };
  const patches = new Map();
  const store = {
    saved: 0,
    state: { policy: {}, active: [entry] },
    getIssue: (id) => (id === issue.id ? issue : null),
    saveIssue() {},
    update(ref, recipe, options) { const target = updateInPlace((id) => this.getIssue?.(id), ref, recipe, options); this.saveIssue?.(target); return target; },
    draft(ref) { return typeof ref === "string" ? this.getIssue?.(ref) : ref; },
    saveState() { store.saved += 1; },
    removeActive(runId) { store.state.active = store.state.active.filter((item) => item.run_id !== runId); },
    listIssues: () => [],
    savePatch: (id, text) => patches.set(id, text),
    say(target, by, kind, text) { target.thread.push({ by, kind, text }); },
    transition(target, to, by, note) {
      target.history.push({ from: target.state, to, by, note });
      target.state = to;
    },
  };
  const worker = { getRun: async () => run };
  const factory = new Factory({ config: { policy: POLICY }, store, workers: { byRun: () => worker }, runs: new RunsReader(runsDir) });
  return { factory, issue, store, patches };
}

const finished = (extra = {}) => ({ run_id: "run-1", def: "build", status: "succeeded", result_text: JSON.stringify({ status: "built", base_sha: "b1", check: "passed" }), ...extra });

// The build, then two nested `jaiph run`s of its agent under its run id.
function nestedRuns() {
  const dir = mkdtempSync(join(tmpdir(), "run-dir-"));
  const dispatched = seedRun(dir, { time: "10-00-00", source: "factory.jh", def: "build", runId: "run-1", patch: patchOf("built.js") });
  seedRun(dir, { time: "10-20-00", source: "main.jh", def: "main", runId: "run-1", patch: patchOf("nested.js") });
  seedRun(dir, { time: "10-40-00", source: "main.jh", def: "main", runId: "run-1" });
  return { dir, dispatched };
}

test("a build whose agent ran jaiph twice under its run id settles with its own patch", async () => {
  const { dir } = nestedRuns();
  const { factory, issue, patches } = building(dir, { run_id: "run-1", def: "build", issue: "I-1", stage: "build" }, finished());
  await factory.settle(factory.store.state.active[0]);
  assert.equal(issue.state, "built", issue.error);
  assert.match(patches.get("I-1"), /built\.js/);
});

test("settling reads the directory kept on the entry; an entry without one resolves by id", async () => {
  const dir = mkdtempSync(join(tmpdir(), "run-dir-key-"));
  // Two runs of the served entry with the id: the lookup by id takes the
  // earlier, the kept directory names the later.
  seedRun(dir, { time: "09-00-00", source: "factory.jh", def: "build", runId: "run-1", patch: patchOf("earlier.js") });
  const kept = seedRun(dir, { time: "10-00-00", source: "factory.jh", def: "build", runId: "run-1", patch: patchOf("kept.js") });

  const withKey = building(dir, { run_id: "run-1", def: "build", issue: "I-1", stage: "build", key: kept }, finished());
  await withKey.factory.settle(withKey.store.state.active[0]);
  assert.match(withKey.patches.get("I-1"), /kept\.js/);

  const old = building(dir, { run_id: "run-1", def: "build", issue: "I-1", stage: "build" }, finished());
  await old.factory.settle(old.store.state.active[0]);
  assert.equal(old.issue.state, "built", old.issue.error);
  assert.match(old.patches.get("I-1"), /earlier\.js/);
});

test("the directory the worker reports is kept on the entry once, while the run runs", async () => {
  const { dir, dispatched } = nestedRuns();
  const entry = { run_id: "run-1", def: "build", issue: "I-1", stage: "build" };
  const run = { run_id: "run-1", def: "build", status: "running", run_dir: `/runs/${dispatched.replace("~", "/")}` };
  const { factory, store } = building(dir, entry, run);
  await factory.settle(entry);
  await factory.settle(entry);
  assert.equal(entry.key, dispatched);
  assert.equal(store.saved, 1, "saved when it was first reported");
  assert.equal(store.state.active.length, 1, "still in flight");
});
