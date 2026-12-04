// The parent lists what waits on a child and acts on it there. The child's
// token stays in the ledger and out of every answer.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { start } from "../server/main.mjs";
import { api, app, base, repo, settings, useFactory } from "./harness.mjs";

useFactory();

const SECRET = "kid-token-for-needs";
const dirs = [];
let kid;
let closedUrl;

async function startChild() {
  const state = mkdtempSync(join(tmpdir(), "factory-e2e-needs-"));
  dirs.push(state);
  const config = join(state, "factory.json");
  writeFileSync(config, JSON.stringify({ check: "true", parent: { url: base } }));
  const started = await start({ ...process.env, ...settings, FACTORY_WORKSPACE: repo, FACTORY_STATE: state, FACTORY_CONFIG: config, FACTORY_TOKEN: SECRET, FACTORY_PROJECT: "kid-project" });
  const url = `http://127.0.0.1:${started.config.port}`;
  await started.factory.setPaused(true);
  const call = async (path, body) => {
    const response = await fetch(`${url}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${SECRET}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, json: await response.json() };
  };
  return { started, url, call };
}

after(async () => {
  await kid?.started.stop();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

test("the parent lists a child's review and approving it there approves it on the child", async () => {
  kid = await startChild();
  const closed = createServer();
  await new Promise((done) => closed.listen(0, "127.0.0.1", done));
  closedUrl = `http://127.0.0.1:${closed.address().port}`;
  await new Promise((done) => closed.close(done));

  assert.equal((await api("/api/settings", { add_child: { id: "kid", url: kid.url, token: SECRET } })).status, 200);
  assert.equal((await api("/api/settings", { add_child: { id: "down", url: closedUrl, token: SECRET } })).status, 200);
  assert.match(readFileSync(join(app.store.dir, "state.json"), "utf8"), new RegExp(SECRET));

  const queued = (await kid.call("/api/issues", { title: "Still queued", body: "Not waiting." })).json;
  const created = (await kid.call("/api/issues", { title: "Waiting review", body: "A patch is ready." })).json;
  const issue = kid.started.store.getIssue(created.id);
  await kid.started.store.update(issue, (draft, op) => {
    draft.patch = { id: "patch-1", files: 1, insertions: 1, deletions: 0, check: "passed", paths: ["README.md"], base_sha: "a".repeat(40) };
    op.transition("review", "factory", "ready for review");
  });

  const needs = await api("/api/needs");
  assert.equal(needs.status, 200);
  const text = JSON.stringify(needs.json);
  assert.equal(text.includes(SECRET), false);
  const direct = needs.json.children.find((child) => child.path === "kid");
  assert.ok(direct.issues.some((item) => item.id === created.id && item.state === "review" && item.title === "Waiting review"));
  assert.equal(direct.issues.some((item) => item.id === queued.id), false);
  const down = needs.json.children.find((child) => child.path === "down");
  assert.equal(down.reachable, false);
  assert.equal("issues" in down, false);
  assert.match(down.error, /cannot reach/);

  const refused = await api(`/api/children/kid/issues/${created.id}/action`, { action: "cancel" });
  assert.equal(refused.status, 405);
  assert.match(refused.json.error, /read-only/);
  assert.equal((await kid.call(`/api/issues/${created.id}`)).json.state, "review");

  const approved = await api(`/api/children/kid/issues/${created.id}/action`, { action: "approve" });
  assert.equal(approved.status, 200, JSON.stringify(approved.json));
  assert.equal(JSON.stringify(approved.json).includes(SECRET), false);
  const after = await kid.call(`/api/issues/${created.id}`);
  assert.equal(after.json.state, "approved");
  assert.equal(after.json.history.at(-1).by, "parent");
  assert.equal(after.json.history.at(-1).note, "patch approved");

  const childActivity = await kid.call("/api/activity");
  assert.ok(childActivity.json.events.some((event) => event.issue === created.id && event.by === "parent" && event.text === "patch approved"));
  const parentActivity = await api("/api/activity");
  assert.equal(JSON.stringify(parentActivity.json).includes(SECRET), false);
  assert.ok(parentActivity.json.events.some((event) => event.by === "human" && event.text === `approved ${created.id} on child kid`));
});
