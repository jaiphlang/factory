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
  act, api, app, base, cloneGit, cursorFile, saveSettings, git, github, home, inClone, newIssue, repo, save, setPolicy, settings, sleep, usageFile, useFactory, waitFor, waitForState,
} from "./harness.mjs";

useFactory();

// Asks for a capacity reading until one taken after this call puts the gate
// in `state`; a probe may already be running with an older reading.
async function gateReaches(state) {
  const since = Date.now();
  return waitFor(`the gate to be ${state}`, async () => {
    const { usage } = (await api("/api/status")).json;
    const fresh = usage.last && Date.parse(usage.last.at) > since;
    if (fresh && usage.state === state && !usage.probing) return usage;
    if (!usage.probing) await api("/api/usage-probe", {});
    return null;
  });
}

test("the capacity gate holds new agent work and lets it go again", async () => {
  rmSync(cursorFile, { force: true });
  writeFileSync(usageFile, "95\n");
  const held = await gateReaches("holding");
  assert.match(held.last.why, /Claude's session is at 95% \(limit 90%\)/);
  assert.doesNotMatch(held.last.why, /Cursor/);
  const { id } = await newIssue("Waits for capacity");
  await sleep(1200);
  assert.equal((await api(`/api/issues/${id}`)).json.state, "queued");

  writeFileSync(usageFile, "20\n");
  const open = await gateReaches("open");
  assert.equal(open.last.tiers.deep, "claude:opus");
  await waitForState(id, ["done"]);

  // A run that dies on a usage limit goes back in line, not to a human,
  // and capacity is read again at once.
  const issue = app.store.getIssue(id);
  app.store.transition(issue, "building", "test", "simulated");
  app.factory.failIssue(issue, "build", "You've hit your session limit · resets 9:20pm");
  assert.equal(issue.state, "ready");
  assert.equal(app.factory.usage().state, "holding");
  assert.equal(app.factory.usage().last.stale, true);
  app.store.transition(issue, "rejected", "test", "cleanup");
  await gateReaches("open");
});

test("held Claude work goes to Cursor when agents.jh lists it and it is logged in", async () => {
  writeFileSync(usageFile, "95\n");
  writeFileSync(cursorFile, "");
  const open = await gateReaches("open");
  assert.deepEqual(open.last.tiers, { deep: "cursor:grok-4.7", quick: "cursor:grok-4.6" });
  assert.equal(open.last.readings.cursor.logged_in, true);
  const { id } = await newIssue("Built while Claude is full");
  await waitForState(id, ["done"]);
  // The build got the readings and picked its agent in agents.jh.
  const build = app.store.getIssue(id).runs.find((run) => run.def === "build");
  const summary = readFileSync(join(app.config.runsDir, app.runs.keyForRunId(build.run_id).replace("~", "/"), "run_summary.jsonl"), "utf8");
  assert.match(summary, /build_on/);
  assert.match(summary, /"backend":"cursor"/);
  rmSync(cursorFile, { force: true });
  writeFileSync(usageFile, "20\n");
  await gateReaches("open");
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
  // One to one: the page's value is in the repository's factory.json.
  assert.equal(JSON.parse(readFileSync(inClone(".jaiph/factory/factory.json"), "utf8")).policy.max_runs_per_day, 123);
  assert.match(cloneGit("log", "-1", "--format=%s"), /Change settings: max_runs_per_day/);
  await setPolicy({ max_runs_per_day: before });
});

test("the worker image is saved to factory.json, validated, and waits for a restart", async () => {
  const fileImage = () => JSON.parse(readFileSync(inClone(".jaiph/factory/factory.json"), "utf8")).worker_image;
  const events = async () => (await api("/api/activity")).json.events.map((event) => event.text);
  const running = app.config.workerImage;
  assert.equal(running, "jaiph-factory/worker:latest", "the harness clears FACTORY_WORKER_IMAGE: the default runs");
  let status = (await api("/api/status")).json;
  assert.deepEqual([status.worker_image, status.worker_image_saved, status.worker_image_next, status.restartable], [running, "", running, false]);

  for (const bad of ["worker; rm -rf /", "two words", "$(id)", "-v", 7]) {
    const refused = await saveSettings({ worker_image: bad });
    assert.equal(refused.status, 409, `accepted ${JSON.stringify(bad)}`);
    assert.match(refused.json.error, /worker_image must be one image reference/);
  }
  assert.equal(fileImage(), undefined, "a refused image is not stored");

  assert.equal((await saveSettings({ worker_image: "example/worker:2" })).status, 200);
  assert.equal(fileImage(), "example/worker:2");
  assert.match(cloneGit("log", "-1", "--format=%s"), /Change settings: worker_image/);
  status = (await api("/api/status")).json;
  assert.equal(status.worker_image, running, "this run keeps the image it started with");
  assert.equal(status.worker_image_saved, "example/worker:2");
  assert.equal(status.worker_image_next, "example/worker:2", "the next start uses the saved image");
  assert.ok((await events()).includes("factory worker image set to example/worker:2; used after a restart"));

  // A refused change leaves the stored one alone.
  assert.equal((await saveSettings({ worker_image: "example/worker:3 extra" })).status, 409);
  assert.equal(fileImage(), "example/worker:2");
  assert.equal((await api("/api/status")).json.worker_image_saved, "example/worker:2");

  // Started without a launcher that restarts it: the restart is refused and not recorded.
  const restart = await api("/api/restart", {});
  assert.equal(restart.status, 409);
  assert.match(restart.json.error, /not started by bin\/factory or a supervisor.*Restart it yourself/);
  assert.equal((await events()).some((text) => /restarting/.test(text)), false);

  // Clearing it goes back to FACTORY_WORKER_IMAGE or the default.
  assert.equal((await saveSettings({ worker_image: null })).status, 200);
  assert.equal(fileImage(), undefined);
  status = (await api("/api/status")).json;
  assert.deepEqual([status.worker_image, status.worker_image_saved, status.worker_image_next], [running, "", running]);
  assert.ok((await events()).includes("factory worker image setting cleared; used after a restart"));
});

test("settings an older factory kept in the ledger move into factory.json", async () => {
  app.store.state.policy = { max_parallel_builds: 3, fallback: "cursor" };
  app.store.state.check = "true";
  app.store.saveState();
  const run = await app.factory.writeSettings(() => {}, "Move settings from the ledger into factory.json");
  await waitFor("the move to land", async () => (await api(`/api/files/saves/${run.run_id}`)).json.status === "succeeded");
  const file = JSON.parse(readFileSync(inClone(".jaiph/factory/factory.json"), "utf8"));
  assert.equal(file.policy.max_parallel_builds, 3);
  assert.equal("fallback" in file.policy, false, "keys the factory no longer knows are dropped");
  assert.equal(file.check, "true");
  assert.equal(app.store.state.policy, undefined, "the ledger no longer keeps settings");
  assert.equal(app.store.state.check, undefined);
  assert.equal(app.factory.policy.max_parallel_builds, 3, "the reloaded file is in effect");
  assert.equal(app.factory.hasLegacySettings(), false);
  assert.equal(await app.factory.writeSettings(() => {}, "nothing"), null, "an unchanged file is not committed");
  assert.equal((await setPolicy({ max_parallel_builds: 1 })).status, 200);
});

test("max_agents is saved to factory.json, sets the agent slots at start, and Settings says when a change waits for a restart", async () => {
  assert.equal(app.factory.policy.max_agents, 4, "absent from the file, it is 4");
  assert.equal(app.config.maxConcurrent, 4, "the worker started with max_agents slots");
  let agents = (await api("/api/status")).json.agents;
  assert.deepEqual(agents, { max: 4, saved: 4, text: "4 agents, shared by priority, then stage in turn, then age", note: "", builds_warning: "" });
  assert.equal((await setPolicy({ max_agents: 6 })).status, 200);
  assert.equal(JSON.parse(readFileSync(inClone(".jaiph/factory/factory.json"), "utf8")).policy.max_agents, 6);
  agents = (await api("/api/status")).json.agents;
  assert.deepEqual([agents.max, agents.saved, agents.note], [4, 6, "Changes to 6 after a restart"]);
  for (const bad of [0, -1, 2.5, "two"]) assert.equal((await setPolicy({ max_agents: bad })).status, 409, String(bad));
  assert.equal((await setPolicy({ max_agents: 4 })).status, 200);
});

test("without a check command nothing is built", async () => {
  assert.equal((await saveSettings({ check: "" })).status, 200);
  assert.equal((await api("/api/status")).json.setup[0].key, "check");
  const { id } = await newIssue("Needs a check command");
  const planned = await waitForState(id, ["ready"]);
  await sleep(800);
  assert.equal((await api(`/api/issues/${id}`)).json.state, "ready");
  assert.equal((await saveSettings({ check: "true" })).status, 200);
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
  assert.ok(dispatches.some((entry) => entry.kind === "system" && entry.def === "capacity"));
  assert.ok(dispatches.some((entry) => entry.kind === "run" && entry.def === "integrate"), "Integrate may call an agent, so it counts");
  assert.ok(!dispatches.some((entry) => entry.kind === "run" && ["sync", "capacity", "validate_landed"].includes(entry.def)));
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

  const graph = await api("/api/graph?def=integrate&depth=2");
  assert.match(graph.json.mermaid, /^flowchart TD/);
  assert.match(graph.json.mermaid, /<b>def<\/b> integrate/);
  assert.equal(graph.json.depth, true);
  const other = await api(`/api/graph?source=${encodeURIComponent(".jaiph/factory/flows/integrate.jh")}&def=main&depth=1`);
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
  assert.ok(history.includes(`,${id},merging,done,factory,landed as ${done.commit.slice(0, 10)}`));
  assert.match(readFileSync(join(dir, "runs.csv"), "utf8"), new RegExp(`,${id},[0-9a-f-]{36},integrate,succeeded\\n`));
  assert.match(readFileSync(join(dir, "dispatch.csv"), "utf8"), new RegExp(`,run,integrate,[0-9a-f-]{36},${id},check,`));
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
    // The worker image and the restart are guarded like every settings write.
    const write = (path, body, headers = {}) => fetch(`${url}/api${path}`, { method: "POST", headers: { ...json, ...headers }, body: JSON.stringify(body) });
    assert.equal((await write("/settings", { worker_image: "example/worker:2" })).status, 401);
    assert.equal((await write("/restart", {})).status, 401);
    assert.equal((await write("/restart", {}, { authorization: "Bearer wrong" })).status, 401);
    assert.equal(locked.config.workerImageSetting, "", "a refused write stores nothing");
    assert.equal(locked.store.dispatches().some((entry) => entry.note === "restarting"), false, "a refused restart is not recorded");
    const allowed = await write("/restart", {}, { authorization: "Bearer s3cret-token" });
    assert.equal(allowed.status, 409, "authorised, but nothing here would start it again");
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
