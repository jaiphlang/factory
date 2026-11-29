// A def this version of the factory calls that the clone's workflows lack:
// what needs it waits with one plain sentence, the rest of the tick goes on,
// and it is never a tick error. Once the defs are read again it runs.

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { api, app, git, newIssue, repo, useFactory, waitFor, waitForState } from "./harness.mjs";

useFactory();

const status = async () => (await api("/api/status")).json;

test("a missing stage def leaves a note on the issue, not a tick error", async () => {
  delete app.factory.defParams.triage;
  const issue = await newIssue("Triage waits for its def");
  const waiting = await waitFor("the note on the issue", async () => {
    const found = (await api(`/api/issues/${issue.id}`)).json;
    return /triage def/.test(found.waiting ?? "") ? found : null;
  });
  assert.equal(waiting.state, "queued");
  assert.equal(waiting.history.length, 1, "waiting adds no history");
  const now = await status();
  assert.equal(now.last_error, "");
  assert.ok(now.missing_defs.some((text) => /no triage def/.test(text)), JSON.stringify(now.missing_defs));

  await app.factory.loadDefs();
  await waitForState(issue.id, ["plan_review", "ready", "built", "reviewed", "review", "done"]);
  assert.deepEqual((await status()).missing_defs, []);
});

test("a missing sync def holds the sync only: triage still starts, with no tick error", async () => {
  delete app.factory.defParams.sync;
  writeFileSync(join(repo, "NOTES.md"), "new on your branch\n");
  git("add", "NOTES.md");
  git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "-m", "notes");
  const issue = await newIssue("Triage goes on without sync");
  await waitForState(issue.id, ["plan_review", "ready", "built", "reviewed", "review", "approved", "done"]);
  const now = await status();
  assert.equal(now.last_error, "");
  assert.equal(now.clone.needs_sync, true, "the clone has not taken your commit");
  assert.ok(now.missing_defs.some((text) => /no sync def/.test(text)));

  await app.factory.loadDefs();
  await waitFor("the sync", async () => !(await status()).clone.needs_sync);
});
