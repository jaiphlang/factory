// The factory as a service: the usage gate, the check command, pausing and
// the budget, the run journal, the ledger files, and the HTTP guards.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { start } from "../server/main.mjs";
import { detectCheck, initRepository, loadConfig } from "../server/workspace/index.mjs";
import {
  act, api, app, base, cloneGit, git, github, home, inClone, newIssue, repo, save, setPolicy, settings, sleep, usageFile, useFactory, waitFor, waitForState,
} from "./harness.mjs";

useFactory();

test("the usage gate holds new agent work and lets it go again", async () => {
  writeFileSync(usageFile, "95\n");
  await api("/api/usage-probe", {});
  const held = await waitFor("the gate to hold", async () => {
    const { usage } = (await api("/api/status")).json;
    return usage.state === "holding" ? usage : null;
  });
  assert.match(held.last.detail, /session 95% used; the threshold is 90%/);
  const { id } = await newIssue("Waits for capacity");
  await sleep(1200);
  assert.equal((await api(`/api/issues/${id}`)).json.state, "queued");

  writeFileSync(usageFile, "20\n");
  await api("/api/usage-probe", {});
  await waitForState(id, ["done"]);
  assert.equal((await api("/api/status")).json.usage.state, "open");

  // A run that dies on a usage limit goes back in line, not to a human.
  const issue = app.store.getIssue(id);
  app.store.transition(issue, "building", "test", "simulated");
  app.factory.failIssue(issue, "build", "Claude usage limit reached; resets at 6pm");
  assert.equal(issue.state, "ready");
  assert.equal(app.factory.usage().state, "holding");
  app.store.transition(issue, "rejected", "test", "cleanup");
  await api("/api/usage-probe", {});
  await waitFor("the gate to open", async () => (await api("/api/status")).json.usage.state === "open");
});

test("with the Cursor fallback on, held work is built on Cursor and Claude takes over again", async () => {
  assert.equal((await setPolicy({ fallback: "cursor", fallback_models: { sonnet: "gpt-5" } })).status, 200);
  assert.equal((await api("/api/status")).json.fallback.state, "ready");
  writeFileSync(usageFile, "95\n");
  // A probe may already be running; ask again until a reading sees 95%.
  await waitFor("the gate to hold", async () => {
    const { usage } = (await api("/api/status")).json;
    if (usage.state === "holding") return true;
    if (!usage.probing) await api("/api/usage-probe", {});
    return false;
  });

  const { id } = await newIssue("Built while Claude is held");
  await waitForState(id, ["done"]);
  const fallback = (await api("/api/status")).json.fallback;
  assert.ok(fallback.runs_24h >= 3, `triage, build and review ran on Cursor (${fallback.runs_24h})`);
  assert.equal(fallback.state, "in_use");
  assert.ok(app.workers.fallback?.url, "the Cursor worker started");

  writeFileSync(usageFile, "20\n");
  await api("/api/usage-probe", {});
  await waitFor("the gate to open", async () => (await api("/api/status")).json.usage.state === "open");
  const before = (await api("/api/status")).json.fallback.runs_24h;
  const back = await newIssue("Built on Claude again");
  await waitForState(back.id, ["done"]);
  const after = (await api("/api/status")).json.fallback;
  assert.equal(after.runs_24h, before, "nothing more ran on Cursor");
  assert.equal(after.state, "ready");
  assert.equal((await setPolicy({ fallback: "off" })).status, 200);
});

test("agent runs per 24 hours default to 80 and take any positive integer", async () => {
  assert.equal(loadConfig({ FACTORY_WORKSPACE: repo }).policy.max_runs_per_day, 80);
  const before = (await api("/api/status")).json.policy.max_runs_per_day;
  for (const bad of [0, -1, 1.5]) {
    const refused = await setPolicy({ max_runs_per_day: bad });
    assert.equal(refused.status, 409);
    assert.match(refused.json.error, /max_runs_per_day/);
  }
  assert.equal((await api("/api/status")).json.policy.max_runs_per_day, before);
  assert.equal((await setPolicy({ max_runs_per_day: 123 })).status, 200);
  assert.equal((await api("/api/status")).json.policy.max_runs_per_day, 123);
  await setPolicy({ max_runs_per_day: before });
});

test("without a check command nothing is built", async () => {
  await api("/api/settings", { check: "" });
  assert.equal((await api("/api/status")).json.setup[0].key, "check");
  const { id } = await newIssue("Needs a check command");
  const planned = await waitForState(id, ["ready"]);
  await sleep(800);
  assert.equal((await api(`/api/issues/${id}`)).json.state, "ready");
  await api("/api/settings", { check: "true" });
  await waitForState(id, ["done"]);
  assert.ok(planned);
});

test("pausing stops new work; the budget counts agent runs only", async () => {
  await api("/api/pause", { paused: true });
  const { id } = await newIssue("Held back");
  await sleep(900);
  assert.equal((await api(`/api/issues/${id}`)).json.state, "queued");
  const status = (await api("/api/status")).json;
  assert.equal(status.paused, true);
  const dispatches = app.store.dispatches();
  assert.equal(status.budget.used, dispatches.filter((entry) => entry.kind === "run").length);
  assert.ok(dispatches.some((entry) => entry.kind === "system" && entry.def === "land"));
  assert.ok(!dispatches.some((entry) => entry.kind === "run" && ["land", "sync", "claude_usage"].includes(entry.def)));
  await api("/api/pause", { paused: false });
  await waitForState(id, ["done"]);
});

test("runs are browsable from disk, with steps, output, artifacts and a graph", async () => {
  const { json: list } = await api("/api/runs?limit=200");
  const build = list.runs.find((run) => run.def === "build" && run.status === "succeeded");
  assert.ok(build, "a build run is listed");
  const { json: detail } = await api(`/api/runs/${encodeURIComponent(build.key)}`);
  assert.ok(detail.steps.some((step) => step.kind === "prompt"));
  assert.ok(detail.artifacts.some((artifact) => artifact.path === "changes.patch"));
  const artifact = await api(`/api/runs/${encodeURIComponent(build.key)}/artifacts/changes.patch`);
  assert.match(artifact.json, /FACTORY_DEMO|OTHER_DEMO/);
  assert.equal((await api(`/api/runs/${encodeURIComponent(build.key)}/artifacts/..%2Frun_summary.jsonl`)).status, 404);
  assert.equal(detail.graphable, true);

  const graph = await api("/api/graph?def=review_merge&depth=2");
  assert.match(graph.json.mermaid, /^flowchart TD/);
  assert.match(graph.json.mermaid, /<b>def<\/b> review_merge/);
  assert.equal(graph.json.depth, true);
  const other = await api(`/api/graph?source=${encodeURIComponent(".jaiph/factory/flows/merge.jh")}&def=run&depth=1`);
  assert.match(other.json.mermaid, /^flowchart TD/);
});

test("the ledger is open files: Markdown issues and CSV logs that reload exactly", async () => {
  const { id } = await newIssue("Kept in plain files", "A request with, commas and \"quotes\".");
  const done = await waitForState(id, ["done"]);
  const dir = app.store.dir;

  const file = readFileSync(join(dir, "issues", `${id}.md`), "utf8");
  assert.match(file, new RegExp(`^---\\nid: "${id}"\\n`));
  assert.match(file, /\nstate: "done"\n/);
  assert.match(file, new RegExp(`\\n# ${id}: Kept in plain files\\n`));
  assert.match(file, /<!-- factory:section request -->\nA request with, commas and "quotes"\./);
  assert.match(file, /<!-- factory:section plan -->\n### Goal/);

  const history = readFileSync(join(dir, "history.csv"), "utf8");
  assert.match(history, /^at,issue,from,to,by,note\n/);
  assert.ok(history.includes(`,${id},landing,done,factory,landed as ${done.commit.slice(0, 10)}`));
  assert.match(readFileSync(join(dir, "runs.csv"), "utf8"), new RegExp(`,${id},[0-9a-f-]{36},land,succeeded\\n`));
  assert.match(readFileSync(join(dir, "dispatch.csv"), "utf8"), new RegExp(`,system,land,[0-9a-f-]{36},${id},land,`));
  assert.ok(existsSync(join(dir, "patches", `${id}.patch`)));
  assert.equal(existsSync(join(dir, "issues", `${id}.json`)), false);

  // Reading the files back gives the same issues the factory has in memory.
  const { Store } = await import("../server/ledger/index.mjs");
  const reloaded = new Store(dir);
  assert.deepEqual(reloaded.getIssue(id), app.store.getIssue(id));
  assert.deepEqual(reloaded.listIssues().map((issue) => [issue.id, issue.state, issue.history.length, issue.runs.length]),
    app.store.listIssues().map((issue) => [issue.id, issue.state, issue.history.length, issue.runs.length]));
});

test("the API refuses foreign hosts, cross-origin calls and non-JSON writes", async () => {
  const { request } = await import("node:http");
  const status = await new Promise((done) => {
    const req = request(`${base}/api/status`, { headers: { host: "evil.example" } }, (res) => done(res.statusCode));
    req.end();
  });
  assert.equal(status, 421);
  assert.equal((await api("/api/issues", { title: "x" }, { origin: "https://evil.example" })).status, 403);
  const form = await fetch(`${base}/api/issues`, { method: "POST", headers: { "content-type": "text/plain" }, body: "{\"title\":\"x\"}" });
  assert.equal(form.status, 415);
});

test("with a token set, the API needs it as a bearer header or the login cookie", async () => {
  const state = mkdtempSync(join(tmpdir(), "factory-e2e-locked-"));
  const locked = await start({ ...process.env, ...settings, FACTORY_WORKSPACE: repo, FACTORY_STATE: state, FACTORY_TOKEN: "s3cret-token" });
  try {
    const url = `http://127.0.0.1:${locked.config.port}`;
    assert.equal((await fetch(`${url}/api/status`)).status, 401);
    assert.equal((await fetch(`${url}/healthz`)).status, 200);
    assert.equal((await fetch(`${url}/`)).status, 200, "the UI shell loads so it can ask for the token");
    assert.equal((await fetch(`${url}/api/status`, { headers: { authorization: "Bearer wrong" } })).status, 401);
    assert.equal((await fetch(`${url}/api/status`, { headers: { authorization: "Bearer s3cret-token" } })).status, 200);
    const json = { "content-type": "application/json" };
    assert.equal((await fetch(`${url}/api/login`, { method: "POST", headers: json, body: '{"token":"nope"}' })).status, 401);
    const login = await fetch(`${url}/api/login`, { method: "POST", headers: json, body: '{"token":"s3cret-token"}' });
    const cookie = login.headers.get("set-cookie").split(";")[0];
    assert.match(login.headers.get("set-cookie"), /HttpOnly; SameSite=Strict/);
    assert.equal((await fetch(`${url}/api/status`, { headers: { cookie } })).status, 200);
  } finally {
    await locked.stop();
    rmSync(state, { recursive: true, force: true });
  }
});

test("a message alone creates an issue with a provisional title; a title is still honoured", async () => {
  const made = await api("/api/issues", { body: "\n## Fix   the login page\nIt crashes on submit." });
  assert.equal(made.status, 201);
  assert.equal(made.json.title, "Fix the login page");
  const long = await api("/api/issues", { body: "x".repeat(200) });
  assert.equal(long.json.title.length, 80);
  assert.equal((await api("/api/issues", { title: "Explicit", body: "text" })).json.title, "Explicit");
  assert.equal((await api("/api/issues", { title: "Only a title" })).status, 201);
  const empty = await api("/api/issues", { body: "  \n " });
  assert.equal(empty.status, 400);
  assert.match(empty.json.error, /message is required/);
});
