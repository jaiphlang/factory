// Waiting patches checked as a batch, end to end: approved patches that went
// stale share one replay and one run of the check command (the check_batch
// def), land one after another, and Activity says what was checked.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { act, api, app, inClone, newIssue, setPolicy, useFactory, waitFor, waitForState } from "./harness.mjs";

useFactory();

test("approved patches that went stale are checked once as a batch and land in order, outside the agent budget", async () => {
  assert.equal((await setPolicy({ auto_merge: "off" })).status, 200);
  const issues = [];
  for (const n of [1, 2, 3]) issues.push(await newIssue(`Batch DEMO_FILE_${n}`));
  for (const { id } of issues) await waitForState(id, ["review"], 120000);

  // Approved together, while nothing moves: one lands on the commit it was
  // merged against, and the other two go stale behind it.
  await api("/api/pause", { paused: true });
  for (const { id } of issues) assert.equal((await act(id, "approve")).status, 200);
  await api("/api/pause", { paused: false });
  const done = [];
  for (const { id } of issues) done.push(await waitForState(id, ["done"], 120000));
  await waitFor("the landed files", async () => {
    try {
      for (const n of [1, 2, 3]) readFileSync(inClone(`DEMO_${n}.md`), "utf8");
      return true;
    } catch {
      return false;
    }
  }, 120000);

  const runs = app.store.dispatches().filter((entry) => entry.def === "check_batch");
  assert.equal(runs.length, 1, "one check for the two stale patches");
  assert.equal(runs[0].kind, "system", "a batch check calls no agent, so it is not counted against the budget");
  const batched = done.filter((issue) => issue.runs.some((run) => run.run_id === runs[0].run_id));
  assert.equal(batched.length, 2);
  for (const issue of batched) {
    assert.equal(issue.runs.find((run) => run.run_id === runs[0].run_id).label, "check (batch of 2)");
    assert.ok(issue.history.some((entry) => /unchanged; your approval stands/.test(entry.note)));
    assert.equal(issue.patch.check, "passed");
  }
  assert.ok(batched[0].landed_at < batched[1].landed_at, "they land in batch order");
  const events = (await api("/api/activity")).json.events.map((event) => event.text);
  const checked = events.find((text) => text.startsWith("checked a batch of 2"));
  assert.match(checked, new RegExp(`^checked a batch of 2 \\(${batched.map((issue) => issue.id).join(", ")}\\) in \\d+s: passed$`));
  for (const n of [1, 2, 3]) assert.match(readFileSync(inClone(`DEMO_${n}.md`), "utf8"), new RegExp(`built: Batch DEMO_FILE_${n}`));

  // With check_batch 1, stale approved patches are replayed one at a time.
  assert.equal((await setPolicy({ check_batch: 1 })).status, 200);
  const more = [];
  for (const n of [4, 5]) more.push(await newIssue(`Batch DEMO_FILE_${n}`));
  for (const { id } of more) await waitForState(id, ["review"], 120000);
  await api("/api/pause", { paused: true });
  for (const { id } of more) await act(id, "approve");
  await api("/api/pause", { paused: false });
  for (const { id } of more) await waitForState(id, ["done"], 120000);
  await waitFor("the lane to settle", async () => !app.factory.laneBusy());
  assert.equal(app.store.dispatches().filter((entry) => entry.def === "check_batch").length, 1, "no new batch");
  await setPolicy({ auto_merge: "low", check_batch: 5 });
});
