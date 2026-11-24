// The watchdog in a demo factory: a run whose journal stops moving is
// flagged, an orphaned issue in flight goes back in line with a history
// note, and the third repeated failure goes to attention instead.

import assert from "node:assert/strict";
import { test } from "node:test";

import { ORPHAN_GRACE_MS } from "../server/factory/watchdog.mjs";
import { act, api, app, newIssue, useFactory, waitFor, waitForState } from "./harness.mjs";

useFactory();

const MINUTE = 60_000;

test("a build whose journal stops moving is flagged once, with its journal's tail", async () => {
  const { id } = await newIssue("DEMO_SLOW Watched while it is quiet");
  await waitForState(id, ["building"]);
  const entry = await waitFor("the build to be in flight", async () => app.store.state.active.find((item) => item.issue === id && item.stage === "build"));
  await waitFor("its journal", async () => app.runs.keyForRunId(entry.run_id));

  // As the watchdog would see it eleven minutes from now, with no new event.
  const later = Date.now() + 11 * MINUTE;
  await app.factory.watch(later);
  await app.factory.watch(later + 1000);
  const stalled = (await api("/api/status")).json.symptoms.find((symptom) => symptom.run_id === entry.run_id);
  assert.equal(stalled?.type, "stalled");
  assert.equal(stalled.issue, id);
  assert.match(stalled.text, /^No new event from build run \w+ for 1\d minutes\.$/);
  assert.ok(stalled.tail.length > 0);
  const said = app.store.getIssue(id).thread.filter((message) => message.by === "watchdog");
  assert.equal(said.length, 1, "said once");
  assert.equal(said[0].text, stalled.text, "in one sentence");
  const activity = (await api("/api/activity")).json.events;
  assert.ok(activity.some((event) => event.by === "watchdog" && event.issue === id && /No new event/.test(event.text)));

  // The build itself goes on: a flag is not a fix.
  await waitForState(id, ["done"], 90_000);
});

test("an orphaned issue is requeued with a history note; the third time it goes to attention", async () => {
  app.factory.setPaused(true);
  try {
    const issue = app.store.createIssue({ title: "Orphaned while building", body: "x", by: "factory" });
    let t = Date.now() + MINUTE;
    const orphan = async () => {
      app.store.transition(issue, "building", "factory", "starting build");
      await app.factory.watch(t);
      await app.factory.watch(t + ORPHAN_GRACE_MS);
      t += 10 * MINUTE;
    };

    await orphan();
    assert.equal(issue.state, "ready");
    const note = issue.history.at(-1);
    assert.equal(note.by, "watchdog");
    assert.equal(note.note, "The issue was building with no build run in flight, so the watchdog put it back in line (fix 1 of 2).");
    const activity = (await api("/api/activity")).json.events;
    assert.ok(activity.some((event) => event.issue === issue.id && event.text === note.note), "the same sentence is in Activity");

    await orphan();
    assert.equal(issue.state, "ready");
    assert.equal(issue.interventions, 2);

    await orphan();
    const parked = (await api(`/api/issues/${issue.id}`)).json;
    assert.equal(parked.state, "attention");
    assert.equal(parked.failed_from, "ready");
    assert.match(parked.error, /^The issue was building with no build run in flight after 2 fixes in a row, so the watchdog stopped/);
    await app.factory.watch(t + 10 * MINUTE);
    assert.equal(app.store.getIssue(issue.id).state, "attention", "no further action");

    // A retry starts the count again.
    assert.equal((await act(issue.id, "retry")).status, 200);
    assert.equal(app.store.getIssue(issue.id).interventions, 0);
    assert.equal((await act(issue.id, "reject")).status, 200);
  } finally {
    app.factory.setPaused(false);
  }
});
