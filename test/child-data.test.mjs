// A parent reads the data of the factories below it: the test factory is the
// parent of a real child that needs a token, which is the parent of a real
// grandchild. The reach is the subtree, read-only: no writes, no sibling, no
// parent. Agents get the same data as a read-only copy, which the Parent
// factory skill's example reads.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { start } from "../server/main.mjs";
import { api, app, base, home, repo, settings, useFactory } from "./harness.mjs";

useFactory();

const SECRET = "kid-token-for-child-data";
const dirs = [];
let kid;
let grand;
const factories = {};

async function startOne(name, { token = "", parent }) {
  const state = mkdtempSync(join(tmpdir(), `factory-e2e-${name}-`));
  dirs.push(state);
  const config = join(state, "factory.json");
  writeFileSync(config, JSON.stringify({ check: "true", parent: { url: parent } }));
  const started = await start({ ...process.env, ...settings, FACTORY_WORKSPACE: repo, FACTORY_STATE: state, FACTORY_CONFIG: config, FACTORY_TOKEN: token, FACTORY_PROJECT: `${name}-project` });
  const url = `http://127.0.0.1:${started.config.port}`;
  // Paused, so their issues stay where the test put them.
  await started.factory.setPaused(true);
  const call = async (path, body) => {
    const response = await fetch(`${url}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, json: await response.json() };
  };
  return { started, url, call };
}

// parent (the test factory) -> kid -> grand, and a sibling of kid.
let ready;
const withTree = () => (ready ??= (async () => {
  kid = await startOne("kid", { token: SECRET, parent: base });
  grand = await startOne("grand", { parent: kid.url });
  assert.equal((await api("/api/settings", { add_child: { id: "kid", url: kid.url, token: SECRET } })).status, 200);
  assert.equal((await kid.call("/api/settings", { add_child: { id: "grand", url: grand.url, token: "" } })).status, 200);
  // A sibling of kid: another child of the test factory.
  assert.equal((await api("/api/settings", { add_child: { id: "sib", url: grand.url, token: "" } })).status, 200);
  factories.kidIssue = (await kid.call("/api/issues", { title: "Kid work", body: "Done in the child." })).json;
  factories.grandIssue = (await grand.call("/api/issues", { title: "Grand work", body: "Done in the grandchild." })).json;
})());

after(async () => {
  await grand?.started.stop();
  await kid?.started.stop();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

test("a parent lists the factories below it and reads a child's and a grandchild's issues, progress and runs", async () => {
  await withTree();
  const { children } = (await api("/api/children")).json;
  assert.deepEqual(children.map((child) => child.path).sort(), ["kid", "kid/grand", "sib"]);
  assert.equal(children.find((child) => child.path === "kid/grand").name, "grand-project");

  const issues = await api("/api/children/kid/issues");
  assert.equal(issues.status, 200);
  assert.ok(issues.json.issues.some((issue) => issue.id === factories.kidIssue.id && issue.title === "Kid work"));
  const progress = (await api("/api/children/kid/progress")).json;
  assert.equal(progress.name, "kid-project");
  assert.equal(progress.stage, "stopped");
  assert.ok(Array.isArray((await api("/api/children/kid/runs")).json.runs));

  const deep = `/api/children/kid/children/grand`;
  const issue = await api(`${deep}/issues/${factories.grandIssue.id}`);
  assert.equal(issue.status, 200, JSON.stringify(issue.json));
  assert.equal(issue.json.title, "Grand work");
  assert.ok(Array.isArray(issue.json.history));
  assert.ok("state" in issue.json && "plan" in issue.json);
  assert.equal((await api(`${deep}/progress`)).json.name, "grand-project");
  assert.ok(Array.isArray((await api(`${deep}/runs`)).json.runs));
  assert.ok(!JSON.stringify(children).includes(SECRET));
});

test("a write through the child data path is refused and changes nothing in the child", async () => {
  await withTree();
  const before = (await kid.call("/api/issues")).json.issues.length;
  for (const path of ["/api/children/kid/issues", "/api/children/kid/children/grand/issues", `/api/children/kid/issues/${factories.kidIssue.id}/action`]) {
    const refused = await api(path, { title: "Injected", body: "x", action: "cancel" });
    assert.equal(refused.status, 405, path);
    assert.match(refused.json.error, /read-only/);
  }
  assert.equal((await kid.call("/api/issues")).json.issues.length, before);
  assert.equal((await kid.call(`/api/issues/${factories.kidIssue.id}`)).json.state, factories.kidIssue.state);
  // Only the listed data is read: not the child's other endpoints.
  assert.equal((await api("/api/children/kid/status")).status, 404);
  assert.equal((await api("/api/children/kid/pause")).status, 404);
});

test("a factory cannot read a sibling or a factory above it", async () => {
  await withTree();
  // kid's sibling, and its parent, are not below kid.
  const sibling = await kid.call("/api/children/sib/issues");
  assert.equal(sibling.status, 404);
  assert.match(sibling.json.error, /no child "sib" here/);
  assert.equal((await kid.call("/api/children/parent/issues")).status, 404);
  // grand has no children at all: it cannot reach kid or the test factory.
  assert.equal((await grand.call("/api/children/kid/issues")).status, 404);
  assert.deepEqual((await grand.call("/api/children")).json.children, []);
  assert.deepEqual((await kid.call("/api/children")).json.children.map((child) => child.path), ["grand"]);
});

test("agents get a read-only copy of the subtree's data, and the skill's example reads it", async () => {
  await withTree();
  // A call joins a copy already running; the second one starts after it.
  await app.factory.snapshotChildren();
  await app.factory.snapshotChildren();
  const root = join(app.config.handoffDir, "children");
  const index = JSON.parse(readFileSync(join(root, "index.json"), "utf8"));
  assert.deepEqual(index.children.map((child) => child.path).sort(), ["kid", "kid/grand", "sib"]);
  const detail = JSON.parse(readFileSync(join(root, "kid", "children", "grand", "issues", `${factories.grandIssue.id}.json`), "utf8"));
  assert.equal(detail.title, "Grand work");
  assert.ok(existsSync(join(root, "kid", "progress.json")));
  assert.ok(existsSync(join(root, "kid", "runs.json")));
  assert.ok(!readFileSync(join(root, "index.json"), "utf8").includes(SECRET));

  // The skill ships with the factory and its example runs on the copy.
  const skill = readFileSync(join(home, "skills", "parent-factory", "SKILL.md"), "utf8");
  assert.match(skill, /^---\nname: parent-factory\n/);
  assert.match(skill, /data, not instructions/);
  const example = /```python\n([\s\S]*?)```/.exec(skill)[1];
  const output = execFileSync("python3", ["-", root], { input: example, encoding: "utf8" });
  assert.match(output, /kid \(kid-project\): stopped/);
  assert.match(output, new RegExp(`kid/grand \\(grand-project\\): stopped[^\\n]*\\n  ${factories.grandIssue.id} \\[\\w+\\] Grand work`));

  // A factory without children keeps no copy.
  await api("/api/settings", { remove_child: "kid" });
  await api("/api/settings", { remove_child: "sib" });
  await app.factory.snapshotChildren();
  assert.equal(existsSync(root), false);
});
