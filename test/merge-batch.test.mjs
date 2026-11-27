// Integrate takes approved patches as one batch, end to end: patches you
// approve together replay in one run and one run of the check command, land
// one commit each in landing order, and Activity says what was integrated.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { act, api, app, cloneGit, inClone, newIssue, setPolicy, useFactory, waitFor, waitForState } from "./harness.mjs";

useFactory();

test("approved patches integrate once as a batch and land one commit each, in order", async () => {
  assert.equal((await setPolicy({ auto_land: "off" })).status, 200);
  const issues = [];
  for (const n of [1, 2, 3]) issues.push(await newIssue(`Batch DEMO_FILE_${n}`));
  for (const { id } of issues) await waitForState(id, ["review"], 120000);

  // Approved together, while nothing moves: Integrate takes all three.
  await api("/api/pause", { paused: true });
  for (const { id } of issues) assert.equal((await act(id, "approve")).status, 200);
  await api("/api/pause", { paused: false });
  const done = [];
  for (const { id } of issues) done.push(await waitForState(id, ["done"], 120000));

  const runs = app.store.dispatches().filter((entry) => entry.def === "integrate");
  assert.equal(runs.length, 1, "one Integrate run for the three");
  for (const issue of done) assert.equal(issue.runs.find((run) => run.run_id === runs[0].run_id).label, "integrate (batch of 3)");
  const order = done.map((issue) => issue.commit);
  assert.deepEqual(cloneGit("rev-list", "--reverse", "-3", "HEAD").split("\n"), order, "one commit each, in landing order");
  for (const [index, issue] of done.entries()) {
    assert.equal(cloneGit("log", "-1", "--format=%s|%(trailers:key=Issue,valueonly,separator=)|%(trailers:key=Approved-by,valueonly,separator=)", issue.commit), `Batch DEMO_FILE_${index + 1}|${issue.id}|human`);
  }
  const events = (await api("/api/activity")).json.events.map((event) => event.text);
  const ids = done.map((issue) => issue.id).join(", ");
  assert.ok(events.includes(`integrated a batch of 3 (${ids}): landed ${ids}`), events.join("\n"));
  for (const n of [1, 2, 3]) assert.match(readFileSync(inClone(`DEMO_${n}.md`), "utf8"), new RegExp(`built: Batch DEMO_FILE_${n}`));

  // With check_batch 1, each approved patch integrates alone.
  assert.equal((await setPolicy({ check_batch: 1 })).status, 200);
  const more = [];
  for (const n of [4, 5]) more.push(await newIssue(`Batch DEMO_FILE_${n}`));
  for (const { id } of more) await waitForState(id, ["review"], 120000);
  await api("/api/pause", { paused: true });
  for (const { id } of more) await act(id, "approve");
  await api("/api/pause", { paused: false });
  for (const { id } of more) await waitForState(id, ["done"], 120000);
  await waitFor("the lane to settle", async () => !app.factory.laneBusy());
  assert.equal(app.store.dispatches().filter((entry) => entry.def === "integrate").length, 3, "one run each");
  await setPolicy({ auto_land: "low", check_batch: 5 });
});
