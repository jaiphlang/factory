// The Help page's assistant end to end: a question becomes an `ask` run of
// the demo agent, its answer comes back, it costs one agent run, and nothing
// in the ledger, the settings or the clone changes. The def gives the agent
// no tools.

import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { api, app, cloneGit, newIssue, useFactory, waitFor, waitForState } from "./harness.mjs";

useFactory();

const answer = (runId) => waitFor("the assistant's answer", async () => {
  const { json } = await api(`/api/assistant/${runId}`);
  return json.state === "running" ? null : json;
});

function snapshot() {
  const issues = join(app.store.dir, "issues");
  return {
    issues: readdirSync(issues).sort().map((name) => readFileSync(join(issues, name), "utf8")),
    settings: readFileSync(app.config.configFile, "utf8"),
    head: cloneGit("rev-parse", "HEAD"),
  };
}

test("a question is answered by the agent, costs one run and changes nothing", async () => {
  const issue = await newIssue("Add a dry-run flag");
  await waitForState(issue.id, ["plan_review", "ready", "built", "reviewed", "review", "done"]);
  await api("/api/pause", { paused: true });
  await waitFor("runs in flight to settle", async () => (await api("/api/status")).json.in_flight.length === 0);
  const before = snapshot();
  const used = (await api("/api/status")).json.budget.used;

  const started = await api("/api/assistant", { question: "What is queued?", history: [{ question: "Hi", answer: "Hello" }] });
  assert.equal(started.status, 202);
  const result = await answer(started.json.run_id);
  assert.equal(result.state, "done");
  assert.match(result.answer, /^Demo answer to: What is queued\?/);
  assert.match(result.answer, new RegExp(`The snapshot lists \\d+ issue\\(s\\): .*${issue.id}`));

  assert.equal((await api("/api/status")).json.budget.used, used + 1);
  await waitFor("the ask run to settle", async () => (await api("/api/status")).json.in_flight.length === 0);
  assert.deepEqual(snapshot(), before);
  await api("/api/pause", { paused: false });
});

test("an agent with no answer and a bad request come back as clear messages", async () => {
  const started = await api("/api/assistant", { question: "DEMO_ASSISTANT_EMPTY please" });
  assert.equal(started.status, 202);
  const result = await answer(started.json.run_id);
  assert.deepEqual(result, { state: "failed", error: "The assistant returned no answer. Ask again." });

  const empty = await api("/api/assistant", { question: "" });
  assert.equal(empty.status, 400);
  assert.equal(empty.json.error, "Type a question first.");
  assert.equal((await api("/api/assistant/no-such-run")).status, 404);
});

test("the ask def gives the agent no tools and no permission to write", () => {
  const entry = readFileSync(new URL("../flows/factory.jh", import.meta.url), "utf8");
  assert.match(entry, /export def ask\(question, history, context, readings\) \{\n {2}return assistant\.main\(question, history, context, readings\)\n\}/);
  const source = readFileSync(new URL("../flows/support/assistant.jh", import.meta.url), "utf8");
  const ask = /^def ask_on\([^)]*\) \{\n {2}config \{\n([\s\S]*?)\n {2}\}/m.exec(source)?.[1];
  assert.ok(ask, "assistant.jh has ask_on with its own config");
  assert.match(ask, /agent\.claude_flags = "--permission-mode default /);
  assert.doesNotMatch(ask, /bypassPermissions|--force|--dangerously/);
  const denied = /--disallowedTools (\S+)"/.exec(ask)[1].split(",");
  for (const tool of ["Bash", "Edit", "Write", "MultiEdit", "NotebookEdit", "Read", "Glob", "Grep", "WebFetch", "WebSearch", "Task"]) assert.ok(denied.includes(tool), tool);
  assert.match(ask, /agent\.cursor_flags = "--mode ask"/);
  assert.match(source, /const agent = agents\.pick\("quick", readings\)\n {2}const backend = agents\.backend_of\(agent\)\n {2}const model = agents\.model_of\(agent\)\n {2}return ask_on\(/);
});
