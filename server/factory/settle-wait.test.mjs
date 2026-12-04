// A sync or an undo that finishes while another writer holds the clone
// waits for it; a writer that never ends is waited for only so long.

import assert from "node:assert/strict";
import { test } from "node:test";

import { Factory } from "./index.mjs";
import { updateInPlace } from "../core/recipe.mjs";

function setup(def) {
  const entry = { run_id: "run-1", def, lane: true };
  const active = [entry, { run_id: "save-1", def: "save_files", lane: true }];
  const activity = [];
  const store = {
    update(ref, recipe, options) { const target = updateInPlace((id) => this.getIssue?.(id), ref, recipe, options); this.saveIssue?.(target); return target; },
    draft(ref) { return typeof ref === "string" ? this.getIssue?.(ref) : ref; },
    state: { active },
    saveState() {},
    removeActive(id) { active.splice(active.findIndex((item) => item.run_id === id), 1); },
    logDispatch: (item) => activity.push(item.note),
  };
  const workers = { byRun: () => ({ getRun: async () => ({ status: "succeeded", result_text: "{}" }) }) };
  const factory = new Factory({ config: { policy: {} }, store, workers, runs: {}, repo: {} });
  const settled = [];
  factory.settleSync = async () => settled.push("sync");
  factory.settleUndo = async () => settled.push("undo");
  return { factory, entry, store, settled, activity };
}

for (const def of ["sync", "undo"]) {
  test(`a ${def} result that settles during a save waits, then settles once the save ends`, async () => {
    const { factory, entry, store, settled } = setup(def);
    await factory.settle(entry);
    await factory.settle(entry);
    assert.deepEqual(settled, []);
    assert.ok(store.state.active.includes(entry));
    await store.removeActive("save-1");
    await factory.settle(entry);
    assert.deepEqual(settled, [def]);
    assert.equal(store.state.active.length, 0);
  });
}

test("a writer that never ends is waited for one stall period, then the result settles and Activity says so", async () => {
  const { factory, entry, settled, activity } = setup("sync");
  await factory.settle(entry);
  assert.deepEqual(settled, []);
  entry.writer_wait_since = new Date(Date.now() - 61 * 60000).toISOString();
  await factory.settle(entry);
  assert.deepEqual(settled, ["sync"]);
  assert.match(activity[0], /save_files has held the clone for over 60 minutes/);
});
