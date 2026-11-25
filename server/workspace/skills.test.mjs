// Importing a skill from GitHub: owner/repo match case-insensitively and
// follow a rename, but the token never leaves the repository's own paths.

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";

import { Skills } from "./skills.mjs";

const SKILL = "---\nname: notes\ndescription: Use for notes.\n---\n\nWrite notes.\n";
let requests = [];
let routes = {};
let origin = "";
const server = createServer((request, response) => {
  requests.push(request.url);
  const route = routes[request.url];
  if (!route) {
    response.statusCode = 404;
    return response.end("{}");
  }
  if (route.redirect) {
    response.writeHead(301, { location: route.redirect.startsWith("/") ? `${origin}${route.redirect}` : route.redirect });
    return response.end();
  }
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify(route.json));
});
const dir = mkdtempSync(join(tmpdir(), "skills-"));
let skills;

before(async () => {
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  origin = `http://127.0.0.1:${server.address().port}`;
  skills = new Skills({ cloneDir: dir, githubApi: origin });
});
after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

// The repository acme/widgets with one skill at its root, whose file lives at `fileUrl`.
function serve(fileUrl = "/repos/acme/widgets/git/blobs/1") {
  routes = {
    "/repos/acme/widgets": { json: { full_name: "acme/widgets" } },
    "/repos/acme/widgets/contents/": { json: [{ type: "file", path: "SKILL.md", size: 80, url: `${origin}${fileUrl}` }] },
    "/repos/acme/widgets/git/blobs/1": { json: { content: Buffer.from(SKILL).toString("base64") } },
  };
}
beforeEach(() => {
  requests = [];
  serve();
});

test("a different-case owner/repo downloads from the canonical repository", async () => {
  routes["/repos/Acme/Widgets"] = routes["/repos/acme/widgets"];
  const draft = await skills.fetchGithubSkill({ source: "Acme/Widgets" }, "t");
  assert.equal(draft.name, "notes");
  assert.deepEqual(draft.files.map((file) => file.path), ["SKILL.md"]);
});

test("a file address in a different case of the repository is accepted", async () => {
  serve("/repos/ACME/Widgets/git/blobs/1");
  routes["/repos/ACME/Widgets/git/blobs/1"] = routes["/repos/acme/widgets/git/blobs/1"];
  assert.equal((await skills.fetchGithubSkill({ source: "acme/widgets" })).name, "notes");
});

test("a renamed repository works through the name its record gives", async () => {
  routes["/repos/acme/old-widgets"] = { redirect: "/repositories/42" };
  routes["/repositories/42"] = routes["/repos/acme/widgets"];
  const draft = await skills.fetchGithubSkill({ source: "acme/old-widgets" }, "t");
  assert.equal(draft.name, "notes");
  assert.ok(requests.includes("/repos/acme/widgets/contents/"), "the listing is read from the canonical name");
});

test("file addresses outside the repository are refused before any request", async () => {
  for (const address of ["/repos/acme/widgets-evil/git/blobs/1", "/repos/other/widgets/git/blobs/1", "/user/keys", "/repos/acme/widgets/../evil/git/blobs/1"]) {
    serve(address);
    routes[address] = routes["/repos/acme/widgets/git/blobs/1"];
    await assert.rejects(skills.fetchGithubSkill({ source: "acme/widgets" }, "t"), /outside acme\/widgets: SKILL\.md/, address);
    assert.ok(!requests.includes(address), address);
  }
});

test("a redirect to another owner or repository is refused before it is followed", async () => {
  routes["/repos/acme/widgets/git/blobs/1"] = { redirect: "/repos/evil/widgets/git/blobs/1" };
  routes["/repos/evil/widgets/git/blobs/1"] = { json: { content: "" } };
  await assert.rejects(skills.fetchGithubSkill({ source: "acme/widgets" }, "t"), /outside acme\/widgets: SKILL\.md/);
  assert.ok(!requests.includes("/repos/evil/widgets/git/blobs/1"));

  serve();
  routes["/repos/acme/widgets"] = { redirect: "/repos/evil/widgets" };
  await assert.rejects(skills.fetchGithubSkill({ source: "acme/widgets" }, "t"), /outside acme\/widgets/);
  assert.ok(!requests.includes("/repos/evil/widgets"));

  serve();
  routes["/repos/acme/widgets/contents/"] = { redirect: "https://elsewhere.test/repos/acme/widgets/contents/" };
  await assert.rejects(skills.fetchGithubSkill({ source: "acme/widgets" }, "t"), /outside acme\/widgets/);
});

test("a record without a valid owner/repo is refused", async () => {
  routes["/repos/acme/widgets"] = { json: { full_name: "../evil" } };
  await assert.rejects(skills.fetchGithubSkill({ source: "acme/widgets" }, "t"), /no owner\/repo/);
  assert.deepEqual(requests, ["/repos/acme/widgets"]);
});
