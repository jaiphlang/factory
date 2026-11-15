// End-to-end: the real control plane, a real `jaiph serve` worker, a real git
// repository, and the deterministic demo agent in place of a model. Covers
// the patch pipeline, every gate, the rules that protect .jaiph, workflow
// editing, the usage gate, the factory's clone, audits, and the HTTP guards.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { createServer } from "node:http";

import { detectCheck, initRepository } from "./init.mjs";
import { start } from "./main.mjs";
import { inspectPatch, sensitivePaths } from "./patch.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const home = resolve(here, "..");
const repo = mkdtempSync(join(tmpdir(), "factory-e2e-"));
const usageFile = join(repo, "usage-percent");
const git = (...argv) => execFileSync("git", argv, { cwd: repo, encoding: "utf8" }).trim();
const cloneGit = (...argv) => execFileSync("git", argv, { cwd: app.config.cloneDir, encoding: "utf8" }).trim();
const inClone = (path) => join(app.config.cloneDir, path);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

let app;
let base;

const settings = {
  FACTORY_PORT: "0",
  FACTORY_DEMO: "1",
  FACTORY_TICK_MS: "150",
  FACTORY_TOKEN: "",
  FACTORY_ISOLATION: "host",
  FACTORY_USAGE_CMD: `python3 ${join(home, "demo", "fake-usage")} ${usageFile}`,
  FACTORY_JAIPH: process.env.FACTORY_JAIPH ?? "jaiph",
  GITHUB_TOKEN: "test-token",
  DOCS_TOKEN: "s3cr3t-docs-token",
};

// A stand-in for the GitHub API: two labelled issues and a pull request,
// and a record of the comments posted back.
const github = { issues: [], comments: [], requests: [] };
const githubServer = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => (body += chunk));
  request.on("end", () => {
    github.requests.push({ method: request.method, url: request.url, auth: request.headers.authorization });
    const comment = /^\/repos\/acme\/widgets\/issues\/(\d+)\/comments$/.exec(request.url);
    response.setHeader("content-type", "application/json");
    if (request.method === "POST" && comment) {
      github.comments.push({ number: comment[1], body: JSON.parse(body).body });
      response.end(JSON.stringify({ html_url: `https://github.test/acme/widgets/issues/${comment[1]}#c` }));
    } else if (request.method === "GET" && request.url.startsWith("/repos/acme/widgets/issues?")) {
      response.end(JSON.stringify(github.issues));
    } else if (request.method === "GET" && request.url === "/repos/acme/skills/contents/skills/changelog") {
      const origin = `http://${request.headers.host}`;
      response.end(JSON.stringify([
        { type: "file", path: "skills/changelog/SKILL.md", size: 80, url: `${origin}/blob/skill` },
        { type: "file", path: "skills/changelog/template.md", size: 20, url: `${origin}/blob/template` },
      ]));
    } else if (request.method === "GET" && request.url.startsWith("/blob/")) {
      const text = request.url === "/blob/skill"
        ? "---\nname: Changelog\ndescription: Use when a change is user-visible.\n---\n\nAdd a line to CHANGELOG.md.\n"
        : "## Unreleased\n";
      response.end(JSON.stringify({ content: Buffer.from(text).toString("base64") }));
    } else {
      response.statusCode = 404;
      response.end(JSON.stringify({ message: "Not Found" }));
    }
  });
});

async function api(path, body, headers = {}) {
  const response = await fetch(`${base}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json = text;
  try {
    json = JSON.parse(text);
  } catch {
    // Plain-text endpoint.
  }
  return { status: response.status, json };
}

async function waitFor(what, probe, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await sleep(150);
  }
  return assert.fail(`timed out waiting for ${what}`);
}

async function waitForState(id, states, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  let task;
  while (Date.now() < deadline) {
    task = (await api(`/api/tasks/${id}`)).json;
    if (states.includes(task.state)) return task;
    if (task.state === "attention") assert.fail(`${id} needs attention: ${task.error}`);
    await sleep(150);
  }
  return assert.fail(`${id} is still ${task?.state} after ${timeoutMs}ms, wanted ${states.join("|")}`);
}

const act = (id, action, extra = {}) => api(`/api/tasks/${id}/action`, { action, ...extra });
const newTask = async (title, body = "x") => (await api("/api/tasks", { title, body })).json;
const setPolicy = (policy) => api("/api/settings", { policy });

async function save(files) {
  const started = await api("/api/files/save", { files });
  if (started.status !== 202) return started.json;
  return waitFor("the save to settle", async () => {
    const record = (await api(`/api/files/saves/${started.json.run_id}`)).json;
    return record.status === "running" ? null : record;
  });
}

before(async () => {
  await new Promise((done) => githubServer.listen(0, "127.0.0.1", done));
  git("init", "--quiet", "--initial-branch", "main");
  writeFileSync(join(repo, "README.md"), "# e2e\n");
  writeFileSync(join(repo, ".gitignore"), "usage-percent\n");
  // Passes unless the built file carries NEEDS_REPAIR without the line the
  // demo agent adds when it is asked to repair a failed check.
  const check = "! grep -qs NEEDS_REPAIR FACTORY_DEMO.md || grep -q 'check repaired' FACTORY_DEMO.md || { echo 'repair line missing' >&2; exit 1; }";
  const result = initRepository(repo, { check });
  assert.equal(result.check, check);
  assert.ok(result.written.includes("flows/factory.jh"));
  const configFile = join(repo, ".jaiph", "factory", "factory.json");
  writeFileSync(configFile, JSON.stringify({
    ...JSON.parse(readFileSync(configFile, "utf8")),
    policy: { max_runs_per_day: 1000 },
    schedules: [
      { id: "security", def: "security_audit", cron: "0 0 1 1 *", args: { profile: "quick", budget: "4", scope: "whole repository" } },
      { id: "docs", def: "docs_parity", cron: "0 0 1 1 *", args: { docs_paths: "README.md" } },
    ],
    connectors: [
      { id: "issues", type: "github", project: "acme/widgets", label: "factory", cron: "0 0 1 1 *", trusted_authors: ["maintainer"] },
    ],
  }));
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "-m", "init");
  app = await start({
    ...process.env,
    ...settings,
    FACTORY_WORKSPACE: repo,
    FACTORY_GITHUB_API: `http://127.0.0.1:${githubServer.address().port}`,
  });
  base = `http://127.0.0.1:${app.config.port}`;
});

after(async () => {
  await app?.stop();
  githubServer.close();
  rmSync(repo, { recursive: true, force: true });
});

test("init copies the workflows, guesses a check command, and commits nothing", async () => {
  const fresh = mkdtempSync(join(tmpdir(), "factory-init-"));
  try {
    execFileSync("git", ["init", "--quiet", "--initial-branch", "main"], { cwd: fresh });
    writeFileSync(join(fresh, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }));
    writeFileSync(join(fresh, "package-lock.json"), "{}");
    assert.deepEqual(detectCheck(fresh), { command: "npm ci && npm test", from: "the test script in package.json" });
    const first = initRepository(fresh);
    assert.equal(first.check, "npm ci && npm test");
    assert.ok(existsSync(join(fresh, ".jaiph", "factory", "flows", "factory.jh")));
    assert.ok(existsSync(join(fresh, ".jaiph", "factory", "skills", "security-audit", "SKILL.md")));
    assert.match(readFileSync(join(fresh, ".gitignore"), "utf8"), /^\.jaiph\/runs\/$/m);
    assert.equal(execFileSync("git", ["log", "--oneline", "--all"], { cwd: fresh, encoding: "utf8" }), "", "init does not commit");

    // A second init leaves your edits alone unless forced.
    const flow = join(fresh, ".jaiph", "factory", "flows", "triage.jh");
    writeFileSync(flow, "# mine\n");
    const again = initRepository(fresh);
    assert.deepEqual(again.written, []);
    assert.equal(readFileSync(flow, "utf8"), "# mine\n");
    assert.ok(initRepository(fresh, { force: true }).written.includes("flows/triage.jh"));

    // The factory refuses to start on workflows that are not committed.
    await assert.rejects(start({ ...process.env, ...settings, FACTORY_WORKSPACE: fresh }), /does not exist|not committed|no factory workflows/);
  } finally {
    rmSync(fresh, { recursive: true, force: true });
  }
});

test("the first start proposes adapting the workflows, and runs the committed ones", async () => {
  assert.ok(existsSync(inClone(".jaiph/factory/flows/factory.jh")));
  assert.equal(git("status", "--porcelain"), "", "the state directory ignores itself");
  const status = (await api("/api/status")).json;
  assert.equal(status.clone.ahead, 0);
  assert.equal(status.isolation, "host");
  assert.deepEqual(status.setup, []);

  const [proposal] = (await api("/api/tasks")).json.tasks;
  assert.equal(proposal.title, "Adapt the factory workflows to this repository");
  assert.equal(proposal.state, "proposed");
  assert.equal(proposal.type, "flows");
  await act(proposal.id, "accept");
  const adapted = await waitForState(proposal.id, ["review"]);
  assert.ok(adapted.patch.paths.every((path) => path.startsWith(".jaiph/")));
  await act(proposal.id, "approve");
  await waitForState(proposal.id, ["done"]);
});

test("a low-risk patch the agent recommends is merged without a human", async () => {
  const { id } = await newTask("Record the first task", "Add a line.");
  const done = await waitForState(id, ["done"]);
  assert.equal(done.risk, "low");
  assert.equal(done.patch.check, "passed");
  assert.equal(done.patch.files, 1);
  assert.equal(done.review.recommendation, "merge");
  assert.deepEqual(done.merge, { auto: true, reasons: [] });
  assert.deepEqual(done.history.map((entry) => entry.to),
    ["queued", "triaging", "ready", "building", "built", "merging", "approved", "landing", "done"]);

  const patch = (await api(`/api/tasks/${id}/patch`)).json;
  assert.match(patch, /^From [0-9a-f]{40} /, "the artifact is a git patch");
  assert.match(patch, /\+\+\+ b\/FACTORY_DEMO\.md/);
  assert.equal(cloneGit("rev-parse", "HEAD"), done.commit);
  assert.match(cloneGit("log", "-1", "--format=%an %s"), /jaiph-factory Record the first task/);
  assert.match(readFileSync(inClone("FACTORY_DEMO.md"), "utf8"), /built: Record the first task/);
  assert.equal(existsSync(join(repo, "FACTORY_DEMO.md")), false, "your checkout is never written to");
  assert.equal(existsSync(join(app.config.scratchDir, `build-${id}`)), false, "scratch clones are removed");
});

test("landed work reaches your checkout only when you pull it", async () => {
  assert.ok((await api("/api/status")).json.clone.ahead >= 2);
  assert.equal(existsSync(join(repo, "FACTORY_DEMO.md")), false);
  assert.equal((await api("/api/clone/pull", {})).status, 202);
  await waitFor("the pull", async () => (await api("/api/status")).json.clone.ahead === 0);
  assert.match(readFileSync(join(repo, "FACTORY_DEMO.md"), "utf8"), /Record the first task/);

  writeFileSync(join(repo, "README.md"), "# e2e\n\nuncommitted\n");
  const { id } = await newTask("Another small task");
  await waitForState(id, ["done"]);
  await api("/api/clone/pull", {});
  const refused = await waitFor("the refusal", async () => {
    const pull = (await api("/api/status")).json.clone.pull;
    return pull && !pull.ok ? pull : null;
  });
  assert.match(refused.error, /uncommitted changes/);
  git("checkout", "--", "README.md");
});

test("the clone takes your new commits before the next merge", async () => {
  writeFileSync(join(repo, "NOTES.md"), "a commit made by a human\n");
  git("add", "NOTES.md");
  git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "-m", "human commit");
  const { id } = await newTask("After a human commit");
  await waitForState(id, ["done"]);
  assert.ok(existsSync(inClone("NOTES.md")));
  assert.match(cloneGit("log", "--format=%s"), /human commit/);
});

test("a high-risk plan waits for approval, and its patch always comes to a human", async () => {
  const created = await newTask("Risky change", "DEMO_HIGH_RISK");
  const planned = await waitForState(created.id, ["plan_review"]);
  assert.equal(planned.risk, "high");
  assert.equal((await act(created.id, "approve")).status, 409, "patch approval is not available yet");
  await act(created.id, "approve_plan", { plan: `${planned.plan}\n\n(edited by a human)` });
  const first = await waitForState(created.id, ["review"]);
  assert.match(first.plan, /edited by a human/);
  assert.equal(first.merge.auto, false);
  assert.match(first.merge.reasons.join(";"), /risk is high/);
  assert.equal(first.review.recommendation, "merge");
  const head = cloneGit("rev-parse", "HEAD");

  assert.equal((await act(created.id, "request_changes")).status, 409, "feedback is required");
  await act(created.id, "request_changes", { text: "Also mention the reviewer." });
  const second = await waitForState(created.id, ["review"]);
  assert.equal(second.attempts, 2);
  assert.equal(cloneGit("rev-parse", "HEAD"), head, "nothing lands while a human is deciding");

  await act(created.id, "approve");
  const done = await waitForState(created.id, ["done"]);
  assert.equal(done.merge.auto, false);
  assert.match(readFileSync(inClone("FACTORY_DEMO.md"), "utf8"), /built: Risky change/);
});

test("with automatic merging off, every patch waits for a human", async () => {
  await setPolicy({ auto_merge: "off" });
  const { id } = await newTask("Small but reviewed");
  const waiting = await waitForState(id, ["review"]);
  assert.match(waiting.merge.reasons.join(";"), /turned off/);
  await act(id, "reject");
  await setPolicy({ auto_merge: "low" });
  assert.equal((await setPolicy({ auto_merge: "always" })).status, 409);
});

test("guardrails send large patches and sensitive paths to a human", async () => {
  const sensitive = await newTask("DEMO_SENSITIVE bump");
  const held = await waitForState(sensitive.id, ["review"]);
  assert.match(held.merge.reasons.join(";"), /package\.json \(a dependency manifest or lockfile\)/);
  await act(sensitive.id, "reject");

  await setPolicy({ auto_merge_max_lines: 1 });
  const big = await newTask("NEEDS_REPAIR two lines");
  const tooBig = await waitForState(big.id, ["review"]);
  assert.match(tooBig.merge.reasons.join(";"), /2 changed lines is over the limit of 1/);
  await act(big.id, "reject");
  await setPolicy({ auto_merge_max_lines: 200 });

  assert.deepEqual(sensitivePaths([".github/workflows/ci.yml", "src/a.js", "deploy/x.sh"], ["deploy/"]).length, 2);
});

test("a reviewing agent that says no sends the patch to a human", async () => {
  const { id } = await newTask("DEMO_REVIEW_REJECT polish");
  const held = await waitForState(id, ["review"]);
  assert.equal(held.review.recommendation, "reject");
  assert.match(held.merge.reasons.join(";"), /reviewing agent says "reject"/);
  await act(id, "reject");
});

test("a failing check is repaired by the agent before the merge step", async () => {
  const { id } = await newTask("NEEDS_REPAIR hardening");
  const done = await waitForState(id, ["done"]);
  assert.equal(done.patch.check, "passed");
  assert.match((await api(`/api/tasks/${id}/patch`)).json, /check repaired/);
  const build = done.runs.find((run) => run.def === "build");
  const run = (await api(`/api/runs/${encodeURIComponent(build.key)}`)).json;
  const checks = run.steps.filter((step) => step.name.endsWith("run_check"));
  assert.deepEqual(checks.map((step) => step.status === 0), [false, true], "first check fails, the retry passes");
});

test("an approval survives a clean replay, and a changed patch comes back", async () => {
  await setPolicy({ auto_merge: "off" });
  const first = await newTask("Parallel one");
  const second = await newTask("Parallel two DEMO_OTHER_FILE");
  const third = await newTask("Parallel three");
  await waitForState(first.id, ["review"]);
  await waitForState(second.id, ["review"]);
  const thirdReview = await waitForState(third.id, ["review"]);

  await act(first.id, "approve");
  await waitForState(first.id, ["done"]);

  // Touches another file: the replay is clean, so the approval stands.
  await act(second.id, "approve");
  const clean = await waitForState(second.id, ["done"]);
  assert.ok(clean.history.some((entry) => /base moved since review/.test(entry.note)));
  assert.ok(clean.history.some((entry) => /your approval stands/.test(entry.note)));
  assert.equal(clean.review.conflicts, "none");

  // Touches the same lines as the first: an agent resolves the conflict,
  // the content changes, and the human is asked again.
  await act(third.id, "approve");
  const back = await waitFor("the third task to return", async () => {
    const task = (await api(`/api/tasks/${third.id}`)).json;
    return task.state === "review" && task.patch.id !== thirdReview.patch.id ? task : null;
  });
  assert.equal(back.review.conflicts, "resolved");
  assert.match(back.merge.reasons.join(";"), /changed while it was replayed/);
  await act(third.id, "approve");
  await waitForState(third.id, ["done"]);
  const text = readFileSync(inClone("FACTORY_DEMO.md"), "utf8");
  assert.match(text, /built: Parallel one/);
  assert.match(text, /built: Parallel three/);
  assert.doesNotMatch(text, /<<<<<<<|>>>>>>>/);
  await setPolicy({ auto_merge: "low" });
});

test("a landed task can be undone with a revert commit", async () => {
  const { id } = await newTask("To be undone");
  const done = await waitForState(id, ["done"]);
  assert.equal((await act(id, "undo")).status, 200);
  const reverted = await waitForState(id, ["reverted"]);
  assert.equal(cloneGit("rev-parse", "HEAD"), reverted.reverted_by);
  assert.match(cloneGit("log", "-1", "--format=%s"), /^Revert "To be undone"/);
  assert.doesNotMatch(readFileSync(inClone("FACTORY_DEMO.md"), "utf8"), /To be undone/);
  assert.ok(done.commit);
});

test("a task patch that touches .jaiph is refused", async () => {
  const head = cloneGit("rev-parse", "HEAD");
  const { id } = await newTask("DEMO_TOUCH_JAIPH sneaky");
  const refused = await waitFor("the refusal", async () => {
    const task = (await api(`/api/tasks/${id}`)).json;
    return task.state === "attention" ? task : null;
  });
  assert.match(refused.error, /may not change anything under \.jaiph/);
  assert.match(refused.error, /\.jaiph\/factory\/flows\/note\.md/);
  assert.equal(cloneGit("rev-parse", "HEAD"), head);
  await act(id, "reject");
});

test("workflows are edited with a prompt, only under .jaiph, and always reviewed", async () => {
  const edit = (await api("/api/files/prompt", { instruction: "Add a note to triage." })).json;
  assert.equal(edit.type, "flows");
  const held = await waitForState(edit.id, ["review"]);
  assert.match(held.merge.reasons.join(";"), /always need a human/);
  assert.deepEqual(held.patch.paths, [".jaiph/factory/flows/triage.jh"]);
  await act(edit.id, "approve");
  await waitForState(edit.id, ["done"]);
  assert.match(readFileSync(inClone(".jaiph/factory/flows/triage.jh"), "utf8"), /Edited by the demo agent/);

  const outside = (await api("/api/files/prompt", { instruction: "DEMO_FLOW_OUTSIDE" })).json;
  const refused = await waitFor("the refusal", async () => {
    const task = (await api(`/api/tasks/${outside.id}`)).json;
    return task.state === "attention" ? task : null;
  });
  assert.match(refused.error, /may only change files under \.jaiph/);
  assert.match(refused.error, /README\.md/);
  await act(outside.id, "reject");
  assert.equal((await api("/api/files/prompt", { instruction: " " })).status, 409);
});

test("a workflow edit that breaks the def contract is rolled back at landing", async () => {
  const edit = (await api("/api/files/prompt", { instruction: "DEMO_FLOW_BREAK" })).json;
  await waitForState(edit.id, ["review"]);
  const head = cloneGit("rev-parse", "HEAD");
  await act(edit.id, "approve");
  const failed = await waitFor("the rollback", async () => {
    const task = (await api(`/api/tasks/${edit.id}`)).json;
    return task.state === "attention" ? task : null;
  });
  assert.match(failed.error, /def agent_ping is missing or no longer exported/);
  assert.equal(failed.failed_from, "approved");
  assert.equal(cloneGit("rev-parse", "HEAD"), head);
  assert.equal(cloneGit("status", "--porcelain", "--untracked-files=no"), "");
  await act(edit.id, "reject");
});

test("files under .jaiph are browsed, checked and saved from the UI", async () => {
  const listing = (await api("/api/files")).json;
  const paths = listing.files.map((file) => file.path);
  assert.ok(paths.includes(".jaiph/factory/flows/factory.jh"));
  assert.ok(!paths.some((path) => path.startsWith(".jaiph/runs") || path.startsWith(".jaiph/factory/state")));
  assert.deepEqual(listing.drift, []);

  const path = ".jaiph/factory/flows/merge.jh";
  const source = (await api(`/api/files?path=${encodeURIComponent(path)}`)).json.content;
  const broken = (await api("/api/files/check", { path, content: `${source}\nexport def broken( {\n` })).json;
  assert.equal(broken.diagnostics[0].code, "E_PARSE");
  assert.equal(broken.diagnostics[0].here, true);
  assert.deepEqual((await api("/api/files/check", { path, content: `${source}\n# fine\n` })).json.diagnostics, []);
  assert.equal(readFileSync(inClone(path), "utf8"), source, "checking never writes to the clone");

  const saved = await save([{ path, content: `${source}\n# edited in the UI\n` }]);
  assert.equal(saved.status, "succeeded");
  assert.equal(cloneGit("rev-parse", "HEAD"), saved.commit);
  assert.match(cloneGit("log", "-1", "--format=%s"), /Edit merge\.jh in the factory UI/);

  const entry = ".jaiph/factory/flows/factory.jh";
  const factory = (await api(`/api/files?path=${encodeURIComponent(entry)}`)).json.content;
  const refused = await save([{ path: entry, content: factory.replace("export def triage(id, title, body, context)", "export def triage(id, title, body, context, extra)") }]);
  assert.equal(refused.status, "failed");
  assert.match(refused.error, /def triage must take \(id, title, body, context\)/);
  assert.equal(cloneGit("rev-parse", "HEAD"), saved.commit, "an invalid edit leaves the clone as it was");
  assert.equal(cloneGit("status", "--porcelain", "--untracked-files=no"), "");

  for (const bad of ["README.md", ".jaiph/../README.md", ".jaiph/runs/x.md", ".jaiph/factory/state/ledger/meta.json"]) {
    assert.equal((await api("/api/files/save", { files: [{ path: bad, content: "x" }] })).status, 400, bad);
    assert.equal((await api(`/api/files?path=${encodeURIComponent(bad)}`)).status, 400, bad);
  }

  const note = await save([{ path: ".jaiph/notes.md", content: "a new file outside the factory folder\n" }]);
  assert.equal(note.status, "succeeded");
  assert.ok(existsSync(inClone(".jaiph/notes.md")));

  // The workflows still work after all that.
  const { id } = await newTask("After the workflow edits");
  await waitForState(id, ["done"]);
});

test("a changed shipped workflow is announced and adopted only by saving it", async () => {
  // Simulate a factory upgrade: this repository's copy and its recorded
  // shipped hash both differ from what the factory ships now.
  const path = ".jaiph/factory/flows/usage.jh";
  const record = JSON.parse((await api(`/api/files?path=${encodeURIComponent(".jaiph/factory/shipped.json")}`)).json.content);
  record.files["flows/usage.jh"] = "0".repeat(64);
  const local = (await api(`/api/files?path=${encodeURIComponent(path)}`)).json.content;
  const staged = await save([
    { path: ".jaiph/factory/shipped.json", content: `${JSON.stringify(record, null, 2)}\n` },
    { path, content: `${local}\n# an older copy\n` },
  ]);
  assert.equal(staged.status, "succeeded");
  const drift = (await api("/api/files")).json.drift;
  assert.deepEqual(drift, [{ path, shipped: "flows/usage.jh", status: "changed", edited_here: true }]);
  assert.match(readFileSync(inClone(path), "utf8"), /an older copy/, "nothing is overwritten");

  const shipped = (await api("/api/files/shipped?path=flows/usage.jh")).json.content;
  assert.equal(shipped, readFileSync(join(home, "flows", "usage.jh"), "utf8"));
  assert.equal((await api("/api/files/shipped?path=../package.json")).status, 400);
  assert.equal((await save([{ path, content: shipped }])).status, "succeeded");
  assert.deepEqual((await api("/api/files")).json.drift, []);
});

test("the usage gate holds new agent work and lets it go again", async () => {
  writeFileSync(usageFile, "95\n");
  await api("/api/usage-probe", {});
  const held = await waitFor("the gate to hold", async () => {
    const { usage } = (await api("/api/status")).json;
    return usage.state === "holding" ? usage : null;
  });
  assert.match(held.last.detail, /session 95% used; the threshold is 90%/);
  const { id } = await newTask("Waits for capacity");
  await sleep(1200);
  assert.equal((await api(`/api/tasks/${id}`)).json.state, "queued");

  writeFileSync(usageFile, "20\n");
  await api("/api/usage-probe", {});
  await waitForState(id, ["done"]);
  assert.equal((await api("/api/status")).json.usage.state, "open");

  // A run that dies on a usage limit goes back in line, not to a human.
  const task = app.store.getTask(id);
  app.store.transition(task, "building", "test", "simulated");
  app.factory.failTask(task, "build", "Claude usage limit reached; resets at 6pm");
  assert.equal(task.state, "ready");
  assert.equal(app.factory.usage().state, "holding");
  app.store.transition(task, "rejected", "test", "cleanup");
  await api("/api/usage-probe", {});
  await waitFor("the gate to open", async () => (await api("/api/status")).json.usage.state === "open");
});

test("without a check command nothing is built", async () => {
  await api("/api/settings", { check: "" });
  assert.equal((await api("/api/status")).json.setup[0].key, "check");
  const { id } = await newTask("Needs a check command");
  const planned = await waitForState(id, ["ready"]);
  await sleep(800);
  assert.equal((await api(`/api/tasks/${id}`)).json.state, "ready");
  await api("/api/settings", { check: "true" });
  await waitForState(id, ["done"]);
  assert.ok(planned);
});

test("triage can ask a question, and can decline", async () => {
  const asking = await newTask("Vague request", "DEMO_ASK");
  const asked = await waitForState(asking.id, ["needs_info"]);
  assert.match(asked.question, /Which module/);
  await act(asking.id, "answer", { text: "The parser." });
  await waitForState(asking.id, ["done"]);

  const declined = await newTask("Off topic", "DEMO_DECLINE");
  assert.equal((await waitForState(declined.id, ["rejected"])).history.at(-1).by, "agent");
});

test("a file dropped into the inbox folder becomes a task", async () => {
  writeFileSync(join(app.store.dir, "inbox", "idea.md"), "# Dropped in by a script\n\nDEMO_DECLINE so it stops at triage.\n");
  const found = await waitFor("the dropped task", async () =>
    (await api("/api/tasks")).json.tasks.find((task) => task.title === "Dropped in by a script"));
  assert.equal(found.source, "file");
  assert.equal(existsSync(join(app.store.dir, "inbox", "idea.md")), false);
});

test("scheduled audits file proposals once and a human accepts or dismisses them", async () => {
  const runAudit = async (id) => {
    assert.equal((await api(`/api/schedules/${id}/run`, {})).status, 202);
    return waitFor(`audit ${id}`, async () => {
      const schedule = (await api("/api/schedules")).json.schedules.find((entry) => entry.id === id);
      return !schedule.running && schedule.last ? schedule.last : null;
    });
  };
  const head = cloneGit("rev-parse", "HEAD");
  const security = await runAudit("security");
  assert.equal(security.status, "succeeded");
  assert.equal(security.filed, 1);
  assert.equal((await runAudit("docs")).filed, 1);
  assert.equal(cloneGit("rev-parse", "HEAD"), head, "an audit changes nothing");

  const proposals = (await api("/api/tasks")).json.tasks.filter((task) => task.state === "proposed" && task.source.startsWith("audit:"));
  assert.equal(proposals.length, 2);
  const finding = proposals.find((task) => task.source === "audit:security");
  assert.equal(finding.severity, "high");
  assert.match(finding.title, /Quote the branch name/);
  assert.equal((await runAudit("security")).filed, 0, "the same root cause is not filed twice");
  await act(finding.id, "dismiss", { text: "Accepted risk." });
  assert.equal((await runAudit("security")).filed, 0, "a dismissed finding stays dismissed");
  const other = proposals.find((task) => task.source === "audit:docs");
  await act(other.id, "accept");
  await waitForState(other.id, ["done"]);
});

test("skills are added from the UI, assigned to steps, and offered to those steps' agents", async () => {
  const change = async (path, body) => {
    const started = await api(path, body);
    assert.equal(started.status, 202, JSON.stringify(started.json));
    const record = await waitFor("the commit", async () => {
      const state = (await api(`/api/files/saves/${started.json.run_id}`)).json;
      return state.status === "running" ? null : state;
    });
    assert.equal(record.status, "succeeded", record.error);
    return record;
  };
  const before = (await api("/api/extensions")).json;
  assert.deepEqual(before.steps.map((step) => step.id), ["triage", "build", "merge", "flows", "audit"]);
  assert.ok(before.skills.some((skill) => skill.name === "security-audit"), "the shipped audit skills are listed");

  await change("/api/extensions/skills", { name: "house-style", description: "Use for every code change.", body: "# House style\n\nPrefer small functions.", stages: ["build"] });
  assert.match(readFileSync(inClone(".jaiph/factory/skills/house-style/SKILL.md"), "utf8"), /^---\nname: house-style\ndescription: Use for every code change\.\n---\n\n# House style/);
  assert.match(cloneGit("log", "-1", "--format=%s"), /Add the house-style skill/);

  // Imported skills are fetched for review first, then added.
  const draft = (await api("/api/extensions/skills/fetch", { source: "acme/skills", path: "skills/changelog" })).json;
  assert.equal(draft.name, "changelog");
  assert.deepEqual(draft.files.map((file) => file.path), ["SKILL.md", "template.md"]);
  assert.equal(existsSync(inClone(".jaiph/factory/skills/changelog")), false, "fetching adds nothing");
  await change("/api/extensions/skills/install", { name: draft.name, files: draft.files, source: draft.source, stages: ["build", "merge"] });
  assert.ok(existsSync(inClone(".jaiph/factory/skills/changelog/template.md")));

  const listed = (await api("/api/extensions")).json.skills;
  assert.deepEqual(listed.find((skill) => skill.name === "changelog").stages, ["build", "merge"]);
  assert.equal(listed.find((skill) => skill.name === "changelog").description, "Use when a change is user-visible.");

  // The build step's agent is told about its skills, and only its own.
  const { id } = await newTask("Uses the skills");
  const done = await waitForState(id, ["done"]);
  assert.match((await api(`/api/tasks/${id}/patch`)).json, /skills offered: changelog, house-style/);
  assert.ok(done);

  await change("/api/extensions/skills/house-style/stages", { stages: ["triage"] });
  const second = await newTask("Uses fewer skills");
  await waitForState(second.id, ["done"]);
  assert.match((await api(`/api/tasks/${second.id}/patch`)).json, /skills offered: changelog\n/);

  await change("/api/extensions/skills/changelog/remove", {});
  assert.equal(existsSync(inClone(".jaiph/factory/skills/changelog")), false);
  assert.ok(!(await api("/api/extensions")).json.skills.some((skill) => skill.name === "changelog"));

  for (const bad of [{ name: "Bad Name", description: "x", body: "y" }, { name: "house-style", description: "x", body: "y" }, { name: "ok", description: "", body: "y" }]) {
    assert.equal((await api("/api/extensions/skills", bad)).status, 400);
  }
  assert.equal((await api("/api/extensions/skills/house-style/stages", { stages: ["deploy"] })).status, 400);
  assert.equal((await api("/api/extensions/skills/install", { name: "evil", files: [{ path: "SKILL.md", content: "x" }, { path: "../../flows/factory.jh", content: "x" }], stages: [] })).status, 400);
});

test("MCP servers are assigned to steps, and secrets stay out of the repository", async () => {
  const change = async (path, body) => {
    const started = await api(path, body);
    assert.equal(started.status, 202, JSON.stringify(started.json));
    const record = await waitFor("the commit", async () => {
      const state = (await api(`/api/files/saves/${started.json.run_id}`)).json;
      return state.status === "running" ? null : state;
    });
    assert.equal(record.status, "succeeded", record.error);
  };
  const stepConfig = (step) => JSON.parse(readFileSync(inClone(`.jaiph/factory/state/mcp/${step}.json`), "utf8"));
  const loaded = (step, name) => waitFor(`${name} in ${step}`, async () => stepConfig(step).mcpServers[name] ?? null);
  assert.deepEqual(stepConfig("build"), { mcpServers: {} }, "a step with no tools loads none");
  assert.match(readFileSync(inClone(".jaiph/factory/flows/factory.jh"), "utf8"), /--mcp-config \.jaiph\/factory\/state\/mcp\/build\.json --strict-mcp-config/);

  await change("/api/extensions/servers", { name: "docs", type: "http", url: "https://mcp.example.test/mcp", headers: { Authorization: "Bearer ${DOCS_TOKEN}" }, stages: ["triage", "build"], note: "Read-only docs" });
  assert.deepEqual(await loaded("build", "docs"), { type: "http", url: "https://mcp.example.test/mcp", headers: { Authorization: "Bearer s3cr3t-docs-token" } });
  assert.ok(stepConfig("triage").mcpServers.docs);
  assert.deepEqual(stepConfig("merge"), { mcpServers: {} }, "the review step was not given the tool");

  // The committed file names the secret; only the ignored state file holds it.
  const committed = readFileSync(inClone(".jaiph/factory/mcp.json"), "utf8");
  assert.match(committed, /Bearer \$\{DOCS_TOKEN\}/);
  assert.doesNotMatch(committed, /s3cr3t/);
  assert.doesNotMatch(cloneGit("log", "-p", "--all"), /s3cr3t-docs-token/);
  assert.equal(cloneGit("status", "--porcelain"), "", "the resolved files are ignored");

  // A server whose secret is not set is not loaded, and the page says why.
  await change("/api/extensions/servers", { name: "tracker", type: "stdio", command: "tracker-mcp", args: ["--read-only"], env: { TOKEN: "${TRACKER_TOKEN}" }, stages: ["triage"] });
  const tracker = (await api("/api/extensions")).json.servers.find((server) => server.name === "tracker");
  assert.match(tracker.problem, /not loaded: TRACKER_TOKEN is not set/);
  await sleep(600);
  assert.equal(stepConfig("triage").mcpServers.tracker, undefined);

  await change("/api/extensions/servers/docs/stages", { stages: ["audit"] });
  await loaded("audit", "docs");
  assert.equal(stepConfig("build").mcpServers.docs, undefined);
  await change("/api/extensions/servers/docs/remove", {});
  await waitFor("the removal", async () => !stepConfig("audit").mcpServers.docs);

  for (const bad of [{ name: "x y", type: "http", url: "https://a.test" }, { name: "x", type: "http", url: "ftp://a.test" }, { name: "x", type: "stdio" }, { name: "x", type: "pipe" }]) {
    assert.equal((await api("/api/extensions/servers", bad)).status, 400, JSON.stringify(bad));
  }

  // A task still runs with the tool configuration in place.
  const { id } = await newTask("After the tool changes");
  await waitForState(id, ["done"]);
});

test("the GitHub connector imports labelled issues once and reports back", async () => {
  github.issues = [
    { number: 7, title: "Crash on empty input", body: "Steps: run with no arguments.", html_url: "https://github.test/acme/widgets/issues/7", user: { login: "stranger" }, labels: [{ name: "factory" }] },
    { number: 8, title: "Tidy the changelog", body: "", html_url: "https://github.test/acme/widgets/issues/8", user: { login: "maintainer" }, labels: [{ name: "factory" }] },
    { number: 9, title: "A pull request", pull_request: {}, user: { login: "stranger" }, labels: [] },
  ];
  const runImport = async () => {
    assert.equal((await api("/api/connectors/issues/run", {})).status, 202);
    return waitFor("the import", async () => {
      const connector = (await api("/api/connectors")).json.connectors[0];
      return !connector.running && connector.last ? connector.last : null;
    });
  };
  const first = await runImport();
  assert.deepEqual([first.status, first.found, first.filed], ["succeeded", 2, 2], "the pull request is skipped");
  const call = github.requests.find((request) => request.method === "GET" && request.url.includes("/issues?"));
  assert.match(call.url, /labels=factory/);
  assert.equal(call.auth, "Bearer test-token");

  const tasks = (await api("/api/tasks")).json.tasks;
  const stranger = tasks.find((task) => task.title === "Crash on empty input");
  const trusted = tasks.find((task) => task.title === "Tidy the changelog");
  assert.equal(stranger.state, "proposed", "an issue from an unknown author waits for a human");
  assert.deepEqual(stranger.external, { type: "github", id: "7", url: "https://github.test/acme/widgets/issues/7", trusted: false });
  assert.match((await api(`/api/tasks/${stranger.id}`)).json.body, /Imported from https:\/\/github\.test\/acme\/widgets\/issues\/7, opened by stranger/);

  // The trusted author's issue runs straight through and is reported.
  const landed = await waitForState(trusted.id, ["done"]);
  assert.equal(landed.merge.auto, true);
  const report = await waitFor("the comment", async () => github.comments.find((comment) => comment.number === "8"));
  assert.match(report.body, new RegExp(`landed a change for this issue as commit \`${landed.commit.slice(0, 12)}\``));

  // An untrusted author's issue never merges without a human.
  await act(stranger.id, "accept");
  const held = await waitForState(stranger.id, ["review"]);
  assert.match(held.merge.reasons.join(";"), /github issue by stranger, who is not in the connector's trusted_authors/);
  await act(stranger.id, "reject", { text: "Cannot reproduce." });
  const declined = await waitFor("the second comment", async () => github.comments.find((comment) => comment.number === "7"));
  assert.match(declined.body, /not working on this issue[\s\S]*Cannot reproduce/);

  const again = await runImport();
  assert.deepEqual([again.found, again.filed], [2, 0], "an issue is filed once");
  await sleep(600);
  assert.equal(github.comments.length, 2, "each outcome is reported once");
  const dispatches = app.store.dispatches();
  assert.ok(dispatches.every((entry) => !["import_issues", "report_issue"].includes(entry.def) || entry.kind === "system"), "connectors do not use the agent budget");
});

test("pausing stops new work; the budget counts agent runs only", async () => {
  await api("/api/pause", { paused: true });
  const { id } = await newTask("Held back");
  await sleep(900);
  assert.equal((await api(`/api/tasks/${id}`)).json.state, "queued");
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

test("a patch is read as data: paths, size, and an id that survives a rebase", () => {
  const patch = (line) => `From abc Mon Sep 17 00:00:00 2001\nSubject: [PATCH] x\n\n---\n a.js | 2 +-\n\ndiff --git a/src/a.js b/src/a.js\nindex 1..2 100644\n--- a/src/a.js\n+++ b/src/a.js\n@@ -${line},2 +${line},2 @@\n ctx\n-old\n+new\n-- \n2.39.0\n`;
  const facts = inspectPatch(patch(1));
  assert.deepEqual(facts.paths, ["src/a.js"]);
  assert.deepEqual([facts.insertions, facts.deletions, facts.lines], [1, 1, 2]);
  assert.equal(inspectPatch(patch(40)).id, facts.id, "line numbers do not change the id");
  assert.notEqual(inspectPatch(patch(1).replace("+new", "+newer")).id, facts.id);
  const rename = inspectPatch("diff --git a/src/old.js b/.jaiph/new.jh\nrename from src/old.js\nrename to .jaiph/new.jh\n");
  assert.deepEqual(rename.paths, [".jaiph/new.jh", "src/old.js"], "both sides of a rename count");
});

test("the API refuses foreign hosts, cross-origin calls and non-JSON writes", async () => {
  const { request } = await import("node:http");
  const status = await new Promise((done) => {
    const req = request(`${base}/api/status`, { headers: { host: "evil.example" } }, (res) => done(res.statusCode));
    req.end();
  });
  assert.equal(status, 421);
  assert.equal((await api("/api/tasks", { title: "x" }, { origin: "https://evil.example" })).status, 403);
  const form = await fetch(`${base}/api/tasks`, { method: "POST", headers: { "content-type": "text/plain" }, body: "{\"title\":\"x\"}" });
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
