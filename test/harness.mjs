// Shared setup for the end-to-end tests: the real control plane, a real
// `jaiph serve` worker, a real git repository, the stub workflows
// (test/fixtures/stub-flows) in place of the shipped flows, and a stand-in for the GitHub API.
//
// Each test file runs in its own process, so each gets its own factory.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before } from "node:test";
import { fileURLToPath } from "node:url";

import { start } from "../server/main.mjs";
import { initStubRepository, stubFlows } from "./stub-flows.mjs";
import { tracedKill } from "./kill.mjs";

const here = dirname(fileURLToPath(import.meta.url));
export const home = resolve(here, "..");
export const repo = mkdtempSync(join(tmpdir(), "factory-e2e-"));
export const usageFile = join(repo, "usage-percent");
// Cursor counts as logged in while this file exists.
export const cursorFile = join(repo, "cursor-logged-in");
// A second repository the agents may read: a related repository.
export const related = mkdtempSync(join(tmpdir(), "factory-related-"));
export const relatedGit = (...argv) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...argv], { cwd: related, encoding: "utf8" }).trim();
export const git = (...argv) => execFileSync("git", argv, { cwd: repo, encoding: "utf8" }).trim();
export const cloneGit = (...argv) => execFileSync("git", argv, { cwd: app.config.cloneDir, encoding: "utf8" }).trim();
export const inClone = (path) => join(app.config.cloneDir, path);
export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

export let app;
export let base;

export const settings = {
  FACTORY_PORT: "0",
  FACTORY_DEMO: "1",
  // The shipped workflows are never served, not even as the last fallback.
  FACTORY_SHIPPED_FLOWS: stubFlows,
  FACTORY_TICK_MS: "150",
  FACTORY_TOKEN: "",
  FACTORY_ISOLATION: "host",
  FACTORY_USAGE_CMD: `python3 ${join(home, "demo", "fake-usage")} ${usageFile}`,
  FACTORY_CURSOR_CMD: `test -f ${cursorFile}`,
  FACTORY_JAIPH: process.env.FACTORY_JAIPH ?? "jaiph",
  GITHUB_TOKEN: "test-token",
  GITLAB_TOKEN: "glpat-test-secret-token",
  // A suite run by a factory's builder inherits that factory's launcher
  // variables: this factory must not think a launcher restarts it, and its
  // worker image comes from factory.json or the default alone.
  FACTORY_SUPERVISED: "",
  FACTORY_WORKER_IMAGE: "",
  // Its agent slots come from factory.json's max_agents alone.
  FACTORY_MAX_CONCURRENT: "",
  // The tests use stand-in agents. Real keys in the environment (as when a
  // factory's builder runs this suite in its worker) must not change what
  // the capacity check sees.
  ANTHROPIC_API_KEY: "",
  CLAUDE_CODE_OAUTH_TOKEN: "",
  CURSOR_API_KEY: "",
  OPENAI_API_KEY: "",
};

// A stand-in for the GitLab API: the open issues of acme/widgets, the notes
// posted back, and every request with the token it carried. `failNotes`
// makes the notes API answer 500.
export const gitlab = { issues: [], notes: [], requests: [], failNotes: false };
const gitlabServer = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => (body += chunk));
  request.on("end", () => {
    gitlab.requests.push({ method: request.method, url: request.url, token: request.headers["private-token"] });
    const note = /^\/projects\/acme%2Fwidgets\/issues\/(\d+)\/notes$/.exec(request.url);
    response.setHeader("content-type", "application/json");
    if (request.method === "POST" && note && gitlab.failNotes) {
      response.statusCode = 500;
      response.end(JSON.stringify({ message: "boom" }));
    } else if (request.method === "POST" && note) {
      gitlab.notes.push({ iid: note[1], body: JSON.parse(body).body });
      response.end(JSON.stringify({ id: 1 }));
    } else if (request.method === "GET" && request.url.startsWith("/projects/acme%2Fwidgets/issues?")) {
      response.end(JSON.stringify(gitlab.issues));
    } else {
      response.statusCode = 404;
      response.end("{}");
    }
  });
});

// A stand-in for the GitHub API: two labelled issues and a pull request,
// and a record of the comments posted back.
export const github = { issues: [], comments: [], requests: [] };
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
    } else if (request.method === "GET" && request.url === "/repos/acme/skills") {
      response.end(JSON.stringify({ full_name: "acme/skills" }));
    } else if (request.method === "GET" && request.url === "/repos/acme/skills/contents/skills/changelog") {
      const origin = `http://${request.headers.host}`;
      response.end(JSON.stringify([
        { type: "file", path: "skills/changelog/SKILL.md", size: 80, url: `${origin}/repos/acme/skills/blob/skill` },
        { type: "file", path: "skills/changelog/template.md", size: 20, url: `${origin}/repos/acme/skills/blob/template` },
      ]));
    } else if (request.method === "GET" && request.url.startsWith("/repos/acme/skills/blob/")) {
      const text = request.url.endsWith("/blob/skill")
        ? "---\nname: Changelog\ndescription: Use when a change is user-visible.\n---\n\nAdd a line to CHANGELOG.md.\n"
        : "## Unreleased\n";
      response.end(JSON.stringify({ content: Buffer.from(text).toString("base64") }));
    } else {
      response.statusCode = 404;
      response.end(JSON.stringify({ message: "Not Found" }));
    }
  });
});

export async function api(path, body, headers = {}) {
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

// Under a full suite in Integrate, test factories can take minutes to answer.
export async function waitFor(what, probe, timeoutMs = 180000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await sleep(150);
  }
  return assert.fail(`timed out waiting for ${what}`);
}

// Under a full suite in Integrate, a stage in a test factory can take minutes.
export async function waitForState(id, states, timeoutMs = 180000) {
  const deadline = Date.now() + timeoutMs;
  let issue;
  while (Date.now() < deadline) {
    issue = (await api(`/api/issues/${id}`)).json;
    if (states.includes(issue.state)) return issue;
    if (issue.state === "attention") assert.fail(`${id} needs attention: ${issue.error}`);
    await sleep(150);
  }
  return assert.fail(`${id} is still ${issue?.state} after ${timeoutMs}ms, wanted ${states.join("|")}`);
}

export const act = (id, action, extra = {}) => api(`/api/issues/${id}/action`, { action, ...extra });
export const newIssue = async (title, body = "x") => (await api("/api/issues", { title, body })).json;
// Settings are commits to factory.json: wait for the save to land.
// A save that changes a workflow runs the flow tests, which can take minutes
// under a full suite.
const SAVE_MS = 180000;

export async function saveSettings(body) {
  const started = await api("/api/settings", body);
  if (started.status !== 202) return started;
  const record = await waitFor("the settings to be saved", async () => {
    const state = (await api(`/api/files/saves/${started.json.run_id}`)).json;
    return state.status === "running" ? null : state;
  }, SAVE_MS);
  return { status: record.status === "succeeded" ? 200 : 400, json: record };
}
export const setPolicy = (policy) => saveSettings({ policy });

export async function save(files) {
  const started = await api("/api/files/save", { files });
  if (started.status !== 202) return started.json;
  return waitFor("the save to settle", async () => {
    const record = (await api(`/api/files/saves/${started.json.run_id}`)).json;
    return record.status === "running" ? null : record;
  }, SAVE_MS);
}

// Kills, with SIGKILL, every process whose command line names one of `dirs`
// (a factory's jaiph serve and its runs) and the process group each run
// leads, also when its serve has died and left it behind. Returns the
// processes that still name a dir afterwards.
export function reap(dirs) {
  const named = () => execFileSync("ps", ["-eo", "pid=,pgid=,args="], { encoding: "utf8" }).split("\n")
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
    .filter((match) => match && Number(match[1]) !== process.pid && dirs.some((dir) => match[3].includes(dir)))
    .map(([, pid, pgid, args]) => ({ pid: Number(pid), pgid: Number(pgid), args }));
  const kill = (target) => tracedKill("harness reap", target, "SIGKILL");
  for (const { pid, pgid } of named()) {
    // A run leads its own group; serve shares the test's group, which stays.
    if (pgid === pid) kill(-pgid);
    kill(pid);
  }
  return named();
}

// Call once at the top of a test file: starts a factory on a scratch
// repository before its tests and stops it after them.
export function useFactory() {
  before(async () => {
    await new Promise((done) => githubServer.listen(0, "127.0.0.1", done));
    await new Promise((done) => gitlabServer.listen(0, "127.0.0.1", done));
    relatedGit("init", "--quiet", "--initial-branch", "main");
    writeFileSync(join(related, "API.md"), "The shared API, version 1.\n");
    relatedGit("add", "-A");
    relatedGit("commit", "--quiet", "-m", "v1");
    git("init", "--quiet", "--initial-branch", "main");
    writeFileSync(join(repo, "README.md"), "# e2e\n");
    writeFileSync(join(repo, ".gitignore"), "usage-percent\n");
    // Passes unless the built file carries NEEDS_REPAIR without the line the
    // demo agent adds when it is asked to repair a failed check.
    const check = "! grep -qs NEEDS_REPAIR FACTORY_DEMO.md || grep -q 'check repaired' FACTORY_DEMO.md || { echo 'repair line missing' >&2; exit 1; }";
    const result = initStubRepository(repo, { check });
    assert.equal(result.check, check);
    assert.ok(result.written.includes("flows/factory.jh"));
    // The same rule as the check, as a test Build can run: FACTORY_DEMO.md is
    // named in docs_paths below, so a build that changes only it runs this
    // file, fails on NEEDS_REPAIR, and is repaired before Integrate.
    mkdirSync(join(repo, "test"), { recursive: true });
    writeFileSync(join(repo, "test", "demo-note.test.mjs"), [
      'import assert from "node:assert/strict";',
      'import { readFileSync } from "node:fs";',
      'import { test } from "node:test";',
      'const note = "FACTORY_DEMO.md";',
      'test("a NEEDS_REPAIR note carries the repair line", () => {',
      '  let text = "";',
      '  try { text = readFileSync(note, "utf8"); } catch { return; }',
      '  assert.ok(!text.includes("NEEDS_REPAIR") || text.includes("check repaired"), "repair line missing");',
      '});',
      "",
    ].join("\n"));
    const configFile = join(repo, ".jaiph", "factory", "factory.json");
    writeFileSync(configFile, JSON.stringify({
      ...JSON.parse(readFileSync(configFile, "utf8")),
      docs_paths: "README.md docs/ FACTORY_DEMO.md",
      policy: { max_runs_per_day: 1000 },
      schedules: [
        { id: "security", def: "security_audit", cron: "0 0 1 1 *", args: { profile: "quick", budget: "4", scope: "whole repository" } },
        { id: "docs", def: "docs_parity", cron: "0 0 1 1 *", args: { docs_paths: "README.md" } },
        // The shipped flows declare these keys; a schedule that lists them is what grants them.
        { id: "github", def: "import_github_issues", cron: "0 0 1 1 *", worker: "host", env: ["GITHUB_TOKEN", "FACTORY_GITHUB_API"], enabled: false, args: { project: "acme/widgets" } },
        { id: "gitlab", def: "import_gitlab_issues", cron: "0 0 1 1 *", worker: "host", env: ["GITLAB_TOKEN", "FACTORY_GITLAB_API"], enabled: false, args: { project: "acme/widgets" } },
      ],
      context: [{ name: "lib", path: related }],
    }));
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "-m", "init");
    app = await start({
      ...process.env,
      ...settings,
      FACTORY_WORKSPACE: repo,
      FACTORY_GITHUB_API: `http://127.0.0.1:${githubServer.address().port}`,
      FACTORY_GITLAB_API: `http://127.0.0.1:${gitlabServer.address().port}`,
    });
    base = `http://127.0.0.1:${app.config.port}`;
  });

  after(async () => {
    await app?.stop();
    githubServer.close();
    gitlabServer.close();
    // A run that outlived stop may still write its journal into the repo.
    reap([repo]);
    for (const dir of [repo, related]) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      } catch (error) {
        console.error(`could not remove ${dir}: ${error.message}`);
      }
    }
  });
}
