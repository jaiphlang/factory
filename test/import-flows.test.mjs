// The GitHub and GitLab import flows' HTTP calls: the list request and its
// token, filing each issue once, the write-back note, the retry after a failed
// note, and the token never printed. The flows run under `jaiph test` (fixtures
// in test/fixtures/import-flows) against one fake server that plays the
// tracker and the factory's API. The control plane's side of an import is in
// intake.test.mjs; the parsing and refusals are in flows/schedules/*.test.jh.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const home = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fixtures = join(home, "test", "fixtures", "import-flows");
const JAIPH = process.env.FACTORY_JAIPH ?? "jaiph";
const GITHUB_SECRET = "ghp-test-secret-token";
const GITLAB_SECRET = "glpat-test-secret-token";
const FACTORY_SECRET = "factory-test-secret-token";

// What the fake server holds and has seen.
const world = {};
function reset() {
  Object.assign(world, {
    githubIssues: [], gitlabIssues: [], failNotes: false,
    requests: [], comments: [], notes: [], filed: new Map(), ended: [], reported: [],
  });
}

function readBody(request) {
  return new Promise((done) => {
    let text = "";
    request.on("data", (chunk) => { text += chunk; });
    request.on("end", () => done(text ? JSON.parse(text) : null));
  });
}

let server;
let apiFile;
let url;

before(async () => {
  reset();
  server = createServer(async (request, response) => {
    const body = await readBody(request);
    const { method } = request;
    const path = request.url;
    world.requests.push({ method, path, github: request.headers.authorization ?? "", gitlab: request.headers["private-token"] ?? "" });
    const send = (status, json) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(json));
    };
    if (path.startsWith("/api/")) {
      if (request.headers.authorization !== `Bearer ${FACTORY_SECRET}`) return send(401, { error: "no" });
      if (method === "POST" && path === "/api/issues") {
        const key = `${body.external.type}:${body.external.project}:${body.external.id}`;
        const known = world.filed.has(key);
        if (!known) world.filed.set(key, body);
        return send(known ? 200 : 201, { id: `I-${world.filed.size}` });
      }
      const listed = path.match(/^\/api\/issues\?external=(\w+)&unreported=1$/);
      if (method === "GET" && listed) {
        return send(200, { issues: world.ended.filter((issue) => issue.external.type === listed[1] && !world.reported.includes(issue.id)) });
      }
      const marked = path.match(/^\/api\/issues\/([\w-]+)\/reported$/);
      if (method === "POST" && marked) {
        world.reported.push(marked[1]);
        return send(200, { ok: true });
      }
      return send(404, {});
    }
    if (method === "GET" && path.startsWith("/repos/acme/widgets/issues?")) return send(200, world.githubIssues);
    if (method === "GET" && path.startsWith("/projects/acme%2Fwidgets/issues?")) return send(200, world.gitlabIssues);
    const comment = path.match(/^\/repos\/acme\/widgets\/issues\/(\d+)\/comments$/);
    const note = path.match(/^\/projects\/acme%2Fwidgets\/issues\/(\d+)\/notes$/);
    if (method === "POST" && (comment || note)) {
      if (world.failNotes) return send(500, { message: "boom" });
      (comment ? world.comments : world.notes).push({ number: (comment ?? note)[1], body: body.body });
      return send(201, {});
    }
    return send(404, {});
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  url = `http://127.0.0.1:${server.address().port}`;
  apiFile = join(mkdtempSync(join(tmpdir(), "factory-import-api-")), "api.json");
  writeFileSync(apiFile, JSON.stringify({ url, token: FACTORY_SECRET }));
});

after(() => server.close());

// Runs one fixture; resolves {ok, output}.
function runFlow(name) {
  const env = {
    GITHUB_TOKEN: GITHUB_SECRET, GITLAB_TOKEN: GITLAB_SECRET, FACTORY_API: apiFile,
    FACTORY_GITHUB_API: url, FACTORY_GITLAB_API: url,
  };
  const grants = Object.entries(env).flatMap(([key, value]) => ["--env", `${key}=${value}`]);
  return new Promise((done) => {
    execFile(JAIPH, ["test", ...grants, join(fixtures, `${name}.test.jh`)], { cwd: home, timeout: 120_000 }, (error, stdout, stderr) => {
      done({ ok: !error, output: `${stdout}${stderr}` });
    });
  });
}

const ended = (type, id, outcome) => ({ id: `I-${id}`, state: "done", outcome, external: { type, project: "acme/widgets", id: String(id) } });
const hasSecret = (text) => [GITHUB_SECRET, GITLAB_SECRET, FACTORY_SECRET].some((secret) => text.includes(secret));

test("the GitHub import lists with the token, files each issue once, and posts each outcome once", async () => {
  reset();
  world.githubIssues = [
    { number: 7, title: "Crash on empty input", body: "Steps.", html_url: "https://github.test/acme/widgets/issues/7", user: { login: "stranger" }, labels: [{ name: "factory" }] },
    { number: 8, title: "Tidy", body: "", html_url: "https://github.test/acme/widgets/issues/8", user: { login: "maintainer" }, labels: [] },
    { number: 9, title: "A pull request", pull_request: {}, user: { login: "maintainer" } },
  ];
  const first = await runFlow("github_yes");
  assert.ok(first.ok, first.output);
  const list = world.requests.find((request) => request.method === "GET" && request.path.includes("/issues?"));
  assert.match(list.path, /^\/repos\/acme\/widgets\/issues\?.*labels=factory/);
  assert.equal(list.github, `Bearer ${GITHUB_SECRET}`);
  assert.deepEqual([...world.filed.values()].map((item) => [item.external.id, item.external.trusted, item.source]), [["7", false, "github"], ["8", true, "github"]], "the pull request is skipped");
  assert.match([...world.filed.values()][0].body, /Imported from https:\/\/github\.test\/acme\/widgets\/issues\/7, opened by stranger/);
  assert.equal(world.comments.length, 0, "nothing had ended yet");

  world.ended = [ended("github", 8, "Landed a change for this issue.")];
  assert.ok((await runFlow("github_yes")).ok);
  assert.equal(world.filed.size, 2, "an issue is filed once");
  assert.deepEqual(world.comments, [{ number: "8", body: "Landed a change for this issue." }]);
  assert.deepEqual(world.reported, ["I-8"]);
  assert.ok((await runFlow("github_yes")).ok);
  assert.equal(world.comments.length, 1, "an outcome is told once");
  assert.ok(!hasSecret(first.output), "no token in the run's output");
});

test("a note GitHub refuses is not marked reported, so the next run tries again", async () => {
  reset();
  world.ended = [ended("github", 8, "Landed.")];
  world.failNotes = true;
  const failed = await runFlow("github_yes");
  assert.ok(!failed.ok);
  assert.deepEqual(world.reported, []);
  assert.ok(!hasSecret(failed.output));
  world.failNotes = false;
  assert.ok((await runFlow("github_yes")).ok);
  assert.deepEqual([world.comments.length, world.reported], [1, ["I-8"]]);
});

test("with write_back no an outcome is only marked reported, on GitHub and on GitLab", async () => {
  reset();
  world.ended = [ended("github", 8, "Landed."), ended("gitlab", 5, "Landed.")];
  assert.ok((await runFlow("github_no")).ok);
  assert.ok((await runFlow("gitlab_no")).ok);
  assert.deepEqual([world.comments.length, world.notes.length], [0, 0]);
  assert.deepEqual(world.reported.sort(), ["I-5", "I-8"]);
});

test("the GitLab import lists with the token, files each issue once, notes each outcome, and retries a failed note", async () => {
  reset();
  const issue = (iid, extra = {}) => ({ iid, title: `Issue ${iid}`, description: "Steps.", web_url: `https://gitlab.test/acme/widgets/-/issues/${iid}`, author: { username: "maintainer" }, labels: ["factory"], ...extra });
  world.gitlabIssues = [issue(7, { author: { username: "stranger" } }), issue(8), issue(9, { source_branch: "fix" })];
  const first = await runFlow("gitlab_yes");
  assert.ok(first.ok, first.output);
  const list = world.requests.find((request) => request.method === "GET" && request.path.includes("/issues?"));
  assert.match(list.path, /^\/projects\/acme%2Fwidgets\/issues\?state=opened&order_by=created_at&sort=asc&per_page=50&labels=factory$/);
  assert.equal(list.gitlab, GITLAB_SECRET);
  assert.deepEqual([...world.filed.values()].map((item) => [item.external.id, item.external.trusted]), [["7", false], ["8", true]], "the merge request is skipped");

  world.ended = [ended("gitlab", 8, "Landed.")];
  world.failNotes = true;
  const failed = await runFlow("gitlab_yes");
  assert.ok(!failed.ok);
  assert.deepEqual([world.notes.length, world.reported], [0, []], "a failed note is not marked");
  world.failNotes = false;
  assert.ok((await runFlow("gitlab_yes")).ok);
  assert.deepEqual(world.notes, [{ number: "8", body: "Landed." }]);
  assert.ok((await runFlow("gitlab_yes")).ok);
  assert.equal(world.notes.length, 1, "each outcome is told once");
  assert.ok(world.requests.every((request) => !request.path.startsWith("/projects/") || request.path.startsWith("/projects/acme%2Fwidgets/issues")), "every request used the encoded project path");
  assert.ok(![first, failed].some((run) => hasSecret(run.output)), "no token in any output");
});
