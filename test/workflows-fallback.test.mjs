// A landed change that breaks the workflows does not stop the factory: the
// running worker keeps its defs, a restarted one serves the last commit
// whose workflows loaded, one issue asks an agent to fix them, and the
// worker goes back to the clone once they load again.

import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { api, app, cloneGit, inClone, useFactory, waitFor } from "./harness.mjs";

useFactory();

const commit = (message) => cloneGit("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "-am", message);
const status = async () => (await api("/api/status")).json;
const loadIssues = async () => (await api("/api/issues")).json.issues.filter((issue) => issue.title === "Fix the workflows: they do not load");

test("a worker that cannot load the workflows falls back to the last good commit and opens one issue", async () => {
  // Paused, so the issue waits instead of being built by the demo agent.
  await api("/api/pause", { paused: true });
  await waitFor("the startup selfcheck to settle", async () => (await status()).in_flight.length === 0);
  const good = cloneGit("rev-parse", "HEAD");
  const record = join(app.config.stateDir, "workflows.json");
  assert.equal(JSON.parse(readFileSync(record, "utf8")).all, good);

  appendFileSync(inClone(".jaiph/factory/flows/factory.jh"), "\nthis is not jaiph\n");
  commit("Break the workflows");
  const broken = cloneGit("rev-parse", "HEAD");
  // The running worker keeps the defs it had.
  const reload = await waitFor("the reload failure", async () => (await status()).worker.problems.find((problem) => problem.kind === "reload"));
  assert.match(reload.error, /E_/);

  // A restart (or a crash) cannot load the clone's workflows: the last good ones.
  await app.workers.host.restart();
  const [problem] = (await status()).worker.problems;
  assert.equal(problem.kind, "fallback");
  assert.equal(problem.commit, good);
  assert.equal(problem.failed, broken);
  assert.ok(existsSync(join(app.config.stateDir, "last-good", good, ".jaiph", "factory", "flows", "factory.jh")));
  assert.ok((await app.workers.host.defs()).some((def) => def.name === "triage"), "the last good defs are served");

  // Ticks go by: still exactly one issue.
  await new Promise((done) => setTimeout(done, 1000));
  const issues = await loadIssues();
  assert.equal(issues.length, 1);
  const issue = (await api(`/api/issues/${issues[0].id}`)).json;
  assert.equal(issue.type, "flows");
  assert.match(issue.plan, new RegExp(`at ${broken.slice(0, 10)}, so it serves the workflows of ${good.slice(0, 10)}`));
  assert.equal((await status()).worker.issue, issue.id);

  // The fix lands: the worker goes back to the clone, and the issue closes.
  cloneGit("-c", "user.name=t", "-c", "user.email=t@example.invalid", "revert", "--no-edit", "HEAD");
  await waitFor("the worker to serve the clone again", async () => (await status()).worker.problems.length === 0);
  assert.equal(app.workers.host.fallback, null);
  assert.equal(JSON.parse(readFileSync(record, "utf8")).all, cloneGit("rev-parse", "HEAD"));
  const closed = await waitFor("the issue to close", async () => {
    const current = (await api(`/api/issues/${issue.id}`)).json;
    return current.state === "rejected" ? current : null;
  });
  assert.match(closed.history.at(-1).note, /load again/);
  assert.equal((await loadIssues()).length, 1);
});
