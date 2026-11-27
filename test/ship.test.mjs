// Shipping landed work end to end: nothing ships after a landing by itself.
// The Ship button runs the repository's ship flow on the host worker with
// the clone's head, and the Floor's record is that run's outcome. The
// outcome lives on clone.pull; clone.ship is only what the button says.
// What ship.jh itself does is test/ship-flow.test.mjs. A Ship schedule is
// test/schedules.test.mjs. Undo of a shipped commit goes through an "Undo
// I-x" issue, since history that left the clone is not rewritten.

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { act, api, app, cloneGit, git, newIssue, repo, sleep, useFactory, waitFor, waitForState } from "./harness.mjs";

useFactory();

const status = async () => (await api("/api/status")).json;
const shipRuns = () => app.store.dispatches().filter((entry) => entry.def === "ship").map((entry) => entry.def);

// The settled outcome: only a settled ship has a head. clone.ship is the
// button; waiting on it, or on pending alone, returns before the flow runs.
const settled = () => waitFor("the ship to settle", async () => {
  const pull = (await status()).clone.pull;
  const busy = app.store.state.active.some((entry) => entry.def === "ship");
  return pull && !pull.pending && "head" in pull && !busy ? pull : null;
});

test("nothing ships after a landing; Ship runs the ship flow and shows what it did", async () => {
  const opened = await status();
  assert.equal(opened.clone.ship.def, "ship");
  assert.equal(opened.clone.ship.description, "Pulls into your checkout.");
  assert.equal(opened.clone.pull, null);

  const { id } = await newIssue("Record a shipped line");
  await waitForState(id, ["done"]);
  await sleep(400);
  assert.deepEqual(shipRuns(), [], "a landing does not ship");
  assert.equal((await status()).clone.pull, null);
  assert.equal(existsSync(join(repo, "FACTORY_DEMO.md")), false);
  assert.ok((await status()).clone.ahead >= 1);

  assert.equal((await api("/api/clone/ship", {})).status, 202);
  const pull = await settled();
  assert.equal(pull.ok, true, pull.error);
  const head = git("rev-parse", "HEAD");
  assert.equal(pull.head, head);
  assert.equal(head, cloneGit("rev-parse", "HEAD"));
  assert.equal(pull.steps, `Pulled ${head} into your checkout.`);
  assert.equal((await status()).clone.ahead, 0);
  const activity = (await api("/api/activity")).json;
  assert.ok(activity.events.some((event) => event.text.startsWith(`shipped to ${head.slice(0, 10)}`)));
  assert.deepEqual(shipRuns(), ["ship"]);
  assert.match(readFileSync(join(repo, "FACTORY_DEMO.md"), "utf8"), /built: Record a shipped line/);
});

test("Undo of a shipped issue files an Undo issue with the inverse patch; the issue is undone when it lands", async () => {
  const shipped = app.store.listIssues().find((issue) => issue.title === "Record a shipped line");
  assert.equal(shipped?.state, "done");
  assert.equal(git("merge-base", "--is-ancestor", shipped.commit, "HEAD"), "", "it is in your checkout");
  assert.equal((await act(shipped.id, "undo")).status, 200);
  const undo = await waitFor("the Undo issue", async () => app.store.listIssues().find((issue) => issue.undoes === shipped.id));
  assert.equal(undo.title, `Undo ${shipped.id}`);
  assert.equal(undo.type, "patch");
  assert.equal(undo.priority, "high");
  assert.equal((await api(`/api/issues/${shipped.id}`)).json.state, "done", "not undone before the Undo issue lands");
  const reviewed = await waitForState(undo.id, ["review", "done"], 120000);
  if (reviewed.state === "review") assert.equal((await act(undo.id, "approve")).status, 200);
  const landed = await waitForState(undo.id, ["done"], 120000);
  const undone = await waitForState(shipped.id, ["reverted"]);
  assert.equal(undone.reverted_by, landed.commit);
  assert.equal(landed.history.some((entry) => entry.to === "building"), false, "no build: it went to the agent review");
  const demo = join(app.config.cloneDir, "FACTORY_DEMO.md");
  assert.doesNotMatch(existsSync(demo) ? readFileSync(demo, "utf8") : "", /built: Record a shipped line/);
  assert.equal(cloneGit("merge-base", "--is-ancestor", shipped.commit, "HEAD"), "", "history that left the clone is kept");
});
