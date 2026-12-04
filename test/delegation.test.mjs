// Delegation end to end: a child factory is added in Settings, a waiting issue
// is delegated to it through the API, and the child's outcome comes back as
// a state of the parent issue. The child is a stand-in HTTP server.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { Worker } from "../server/workers/index.mjs";
import { loadBehaviour, loadConfig } from "../server/workspace/index.mjs";
import { act, api, app, newIssue, useFactory, waitForState } from "./harness.mjs";

useFactory();

const SECRET = "child-token-not-for-display";
const child = { issues: new Map() };
const server = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => (body += chunk));
  request.on("end", () => {
    response.setHeader("content-type", "application/json");
    if (request.headers.authorization !== `Bearer ${SECRET}`) {
      response.statusCode = 401;
      return response.end(JSON.stringify({ error: "token required" }));
    }
    if (request.method === "POST" && request.url === "/api/issues") {
      const id = `I-${String(child.issues.size + 1).padStart(4, "0")}`;
      child.issues.set(id, { id, state: "queued", ...JSON.parse(body) });
      response.statusCode = 201;
      return response.end(JSON.stringify(child.issues.get(id)));
    }
    const issue = child.issues.get(request.url.replace("/api/issues/", ""));
    response.statusCode = issue ? 200 : 404;
    return response.end(JSON.stringify(issue ?? { error: "no such issue" }));
  });
});
let childUrl;

before(async () => {
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  childUrl = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

// Delegates while the factory is paused, so triage does not take the issue first.
async function delegated(title) {
  await api("/api/pause", { paused: true });
  const issue = await newIssue(title, "Do it on the child.");
  const result = await api(`/api/issues/${issue.id}/delegate`, { child: "web" });
  await api("/api/pause", { paused: false });
  assert.equal(result.status, 200, JSON.stringify(result.json));
  return result.json;
}

test("a child is added and removed through the settings API, and its token never comes back", async () => {
  const added = await api("/api/settings", { add_child: { id: "web", url: childUrl, token: SECRET } });
  assert.equal(added.status, 200);
  assert.deepEqual(added.json.children, [{ id: "web", url: childUrl, source: "settings", token_env: "", token: "set" }]);
  const status = await api("/api/status");
  assert.deepEqual(status.json.children, added.json.children);
  assert.ok(!JSON.stringify(status.json).includes(SECRET));
  assert.ok(!app.workers.lines.join("\n").includes(SECRET));
  const ledger = JSON.parse(readFileSync(join(app.store.dir, "state.json"), "utf8"));
  assert.equal(ledger.children.find((entry) => entry.id === "web").token, SECRET);
  assert.equal(app.store.dir.startsWith(app.config.cloneDir), false);
  const cloneConfig = readFileSync(join(app.config.cloneDir, ".jaiph", "factory", "factory.json"), "utf8");
  assert.equal(cloneConfig.includes(SECRET), false);

  const self = await api("/api/settings", { add_child: { id: "me", url: `http://127.0.0.1:${app.config.port}`, token: "x" } });
  assert.equal(self.status, 409);
  assert.match(self.json.error, /is this factory/);
  const bad = await api("/api/settings", { add_child: { id: "Bad Id", url: childUrl } });
  assert.equal(bad.status, 409);
  assert.match(bad.json.error, /child id must be lowercase/);

  await api("/api/settings", { add_child: { id: "spare", url: "https://spare.example.test", token: "" } });
  const removed = await api("/api/settings", { remove_child: "spare" });
  assert.deepEqual(removed.json.children.map((entry) => entry.id), ["web"]);
});

test("a delegated issue is filed on the child, shows it, and comes to review when the child is done", async () => {
  const issue = await delegated("Add a blue button");
  assert.equal(issue.state, "delegated");
  assert.equal(issue.delegated.child, "web");
  const remote = child.issues.get(issue.delegated.issue);
  assert.equal(remote.title, "Add a blue button");
  assert.ok(!JSON.stringify(issue).includes(SECRET));

  const card = (await api("/api/issues")).json.issues.find((entry) => entry.id === issue.id);
  assert.deepEqual(card.delegated, { child: "web", issue: remote.id, state: "queued" });

  Object.assign(remote, { state: "done", summary: "A blue button." });
  const reviewed = await waitForState(issue.id, ["review"], 15000);
  assert.equal(reviewed.summary, "A blue button.");
  assert.equal(reviewed.patch, null);

  const changes = await act(issue.id, "request_changes", { text: "Bigger" });
  assert.equal(changes.status, 409);
  const approved = await act(issue.id, "approve");
  assert.equal(approved.status, 200);
  assert.equal(approved.json.state, "done");
});

test("a child that rejects the issue surfaces the reason on the parent", async () => {
  const issue = await delegated("Rewrite everything");
  Object.assign(child.issues.get(issue.delegated.issue), { state: "rejected", thread: [{ by: "human", kind: "rejected", text: "Not ours." }] });
  const back = await waitForState(issue.id, ["needs_info"], 15000);
  assert.match(back.question, /is rejected: Not ours\./);
});

test("config validation rejects a bad child, and child tokens stay out of the worker", async () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-children-"));
  try {
    const file = join(dir, "factory.json");
    const load = (children) => {
      writeFileSync(file, JSON.stringify({ children }));
      return loadBehaviour(loadConfig({ FACTORY_WORKSPACE: dir, FACTORY_CONFIG: file }));
    };
    assert.throws(() => load([{ id: "a", url: "file:///etc/passwd" }]), /http or https/);
    assert.throws(() => load([{ id: "a", url: "http://a.test" }, { id: "a", url: "http://b.test" }]), /child ids must be unique/);
    assert.throws(() => load([{ id: "a", url: "http://user:pw@a.test" }]), /must not hold credentials/);
    assert.throws(() => load([{ id: "a", url: "http://a.test", token_env: "not a name" }]), /token_env/);
    assert.throws(() => load([{ id: "a", url: "http://a.test", token: "secret" }]), /cannot store its token in factory.json/);
    assert.deepEqual(load([{ id: "a", url: "http://a.test/", token_env: "A_TOKEN" }]).children, [{ id: "a", url: "http://a.test", token_env: "A_TOKEN", token: "" }]);

    const config = {
      ...app.config,
      env: { A_TOKEN: "secret", PATH: "/bin", FACTORY_TOKEN: "parent-secret" },
      children: [{ id: "a", url: "http://a.test", token_env: "A_TOKEN", token: "" }],
    };
    const local = new Worker(config, "all").localCommand();
    assert.equal(local.env.A_TOKEN, undefined);
    assert.equal(local.env.FACTORY_TOKEN, undefined);
    assert.equal(local.env.PATH, "/bin");
    const docker = await new Worker(config, "agent").dockerCommand();
    assert.equal(docker.env.A_TOKEN, undefined);
    assert.equal(docker.env.FACTORY_TOKEN, undefined);
    assert.equal(docker.args.some((arg) => arg === "A_TOKEN" || String(arg).includes("secret")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("approving a child result does not land a patch a note left in place", async () => {
  for (const check of ["passed", "failed"]) {
    await api("/api/pause", { paused: true });
    const created = await newIssue(`Built then delegated ${check}`, "Built here first.");
    const stored = app.store.getIssue(created.id);
    const patch = { id: `patch-${created.id}`, files: 1, insertions: 4, deletions: 1, paths: ["a.js"], check, base_sha: "abc1234" };
    await app.store.update(stored, (draft) => {
      draft.patch = patch;
    });
    const noted = await act(created.id, "comment", { text: "send this to the child" });
    assert.equal(noted.status, 200, JSON.stringify(noted.json));
    assert.equal(noted.json.state, "queued");
    assert.equal(noted.json.patch.id, patch.id);
    assert.equal(noted.json.patch.check, check);
    const result = await api(`/api/issues/${created.id}/delegate`, { child: "web" });
    await api("/api/pause", { paused: false });
    assert.equal(result.status, 200, JSON.stringify(result.json));
    Object.assign(child.issues.get(result.json.delegated.issue), { state: "done", summary: "Child finished." });
    const reviewed = await waitForState(created.id, ["review"], 15000);
    assert.equal(reviewed.patch.id, patch.id);
    assert.equal(reviewed.patch.check, check);
    const approved = await act(created.id, "approve");
    assert.equal(approved.status, 200, JSON.stringify(approved.json));
    assert.equal(approved.json.state, "done");
    assert.equal(approved.json.approved_patch_id, "");
    assert.equal(approved.json.commit ?? "", "");
    assert.equal(approved.json.patch.id, patch.id);
  }
});
