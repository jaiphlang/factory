import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { ActionError } from "../core/errors.mjs";
import { Store } from "../ledger/index.mjs";
import { factoryStage, factoryTree, startChild, stopChild } from "./factories.mjs";

// Stand-in factories: each answers GET /api/factories with the tree the test
// sets, and POST /api/pause by flipping its own switch.
function standIn(token) {
  const fake = { paused: false, tree: null, instance: "", requests: [] };
  fake.server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      fake.requests.push({ method: request.method, url: request.url, body });
      response.setHeader("content-type", "application/json");
      if (request.headers.authorization !== `Bearer ${token}`) {
        response.statusCode = 401;
        return response.end(JSON.stringify({ error: "token required" }));
      }
      if (request.method === "POST" && request.url === "/api/pause") {
        fake.paused = JSON.parse(body).paused;
        return response.end(JSON.stringify({ paused: fake.paused }));
      }
      const tree = fake.tree ?? { name: "kid", instance: "kid-1", stage: fake.paused ? "stopped" : "idle", detail: "", reachable: true, children: [] };
      return response.end(JSON.stringify({ tree, instance: fake.instance || tree.instance }));
    });
  });
  return fake;
}

const kid = standIn("kid-secret");
const top = standIn("top-secret");
const dirs = [];
let closedUrl;

const listen = async (fake) => {
  await new Promise((done) => fake.server.listen(0, "127.0.0.1", done));
  fake.url = `http://127.0.0.1:${fake.server.address().port}`;
};

function makeFactory({ children = [], parent = null, paused = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "factory-tree-"));
  dirs.push(dir);
  return {
    config: { project: "middle", host: "127.0.0.1", port: 7433, publicHosts: [], env: { KID_TOKEN: "kid-secret", TOP_TOKEN: "top-secret" }, children, parent },
    store: new Store(dir),
    paused,
    log: () => {},
  };
}

before(async () => {
  await listen(kid);
  await listen(top);
  const closed = createServer();
  await new Promise((done) => closed.listen(0, "127.0.0.1", done));
  closedUrl = `http://127.0.0.1:${closed.address().port}`;
  await new Promise((done) => closed.close(done));
});

after(() => {
  kid.server.close();
  top.server.close();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

test("the stage is where an agent works, else where a human is waited for, else idle", async () => {
  const factory = makeFactory();
  assert.deepEqual(factoryStage(factory), { stage: "idle", working: false, detail: "" });
  const plan = await factory.store.createIssue({ title: "a" });
  await factory.store.transition(plan, "plan_review", "factory", "");
  assert.equal(factoryStage(factory).stage, "plan");
  const review = await factory.store.createIssue({ title: "b" });
  await factory.store.transition(review, "review", "factory", "");
  assert.deepEqual(factoryStage(factory), { stage: "review", working: false, detail: "1 review, 1 plan review" });
  const building = await factory.store.createIssue({ title: "c" });
  await factory.store.transition(building, "building", "factory", "");
  assert.deepEqual(factoryStage(factory), { stage: "build", working: true, detail: "1 building, 1 review, 1 plan review" });
  factory.paused = true;
  assert.equal(factoryStage(factory).stage, "stopped");
});

test("the tree goes down through every child; one that does not answer is stopped", async () => {
  kid.tree = {
    name: "kid", instance: "kid-1", stage: "build", working: true, detail: "1 building", reachable: true,
    url: "javascript:alert(1)", secret: "dropped",
    children: [{ name: "grandkid", instance: "g-1", id: "deep", url: "http://deep.test/", stage: "nonsense", children: [] }],
  };
  const factory = makeFactory({ children: [
    { id: "kid", url: kid.url, token_env: "KID_TOKEN", token: "" },
    { id: "gone", url: closedUrl, token_env: "", token: "" },
  ] });
  const { tree, instance } = await factoryTree(factory);
  assert.equal(tree.instance, instance);
  assert.equal(tree.name, "middle");
  assert.equal(tree.stage, "idle");
  const [child, gone] = tree.children;
  assert.equal(child.id, "kid");
  assert.equal(child.url, kid.url, "the parent's address for its child wins");
  assert.equal(child.stage, "build");
  assert.equal(child.secret, undefined);
  assert.deepEqual(child.children.map((node) => [node.name, node.url, node.stage]), [["grandkid", "http://deep.test", "stopped"]]);
  assert.equal(kid.requests.at(-1).url, "/api/factories?down=7&up=0");
  assert.equal(gone.stage, "stopped");
  assert.equal(gone.reachable, false);
  assert.match(gone.error, /cannot reach child "gone"/);

  const shallow = await factoryTree(factory, { down: 0 });
  assert.deepEqual(shallow.tree.children, []);
  kid.tree = null;
});

test("the tree goes up through the parent, which lists this factory among its children", async () => {
  const factory = makeFactory({ parent: { url: top.url, token_env: "TOP_TOKEN", token: "" } });
  const { instance } = await factoryTree(factory, { up: 0 });
  top.instance = "top-1";
  top.tree = { name: "top", instance: "top-1", stage: "idle", children: [{ id: "middle", url: "http://middle.test", name: "middle", instance, stage: "triage", working: true, children: [] }] };
  const { tree } = await factoryTree(factory);
  assert.equal(top.requests.at(-1).url, "/api/factories?down=9&up=7");
  assert.equal(tree.name, "top");
  assert.equal(tree.url, top.url, "this factory knows its parent's address");
  assert.deepEqual(tree.children.map((node) => node.instance), [instance]);

  // A parent that does not list this factory gets it added under itself.
  top.tree = { name: "top", instance: "top-1", stage: "idle", children: [] };
  const added = await factoryTree(factory);
  assert.deepEqual(added.tree.children.map((node) => node.name), ["middle"]);

  // An unreachable parent is shown stopped, above this factory.
  factory.config.parent = { url: closedUrl, token_env: "", token: "" };
  const lost = await factoryTree(factory);
  assert.equal(lost.tree.stage, "stopped");
  assert.equal(lost.tree.reachable, false);
  assert.match(lost.tree.error, /cannot reach the parent factory/);
  assert.equal(lost.tree.children[0].instance, instance);
  top.tree = null;
  top.instance = "";
});

test("stop and start flip the child's pause switch, only from the other state, and go in Activity", async () => {
  kid.paused = false;
  const factory = makeFactory({ children: [
    { id: "kid", url: kid.url, token_env: "KID_TOKEN", token: "" },
    { id: "wrong", url: kid.url, token_env: "", token: "not-it" },
  ] });
  const stopped = await stopChild(factory, "kid");
  assert.equal(kid.paused, true);
  assert.equal(stopped.stage, "stopped");
  await assert.rejects(stopChild(factory, "kid"), (error) => error instanceof ActionError && /already stopped/.test(error.message));
  const started = await startChild(factory, "kid");
  assert.equal(kid.paused, false);
  assert.equal(started.stage, "idle");
  await assert.rejects(startChild(factory, "kid"), /already running/);
  await assert.rejects(stopChild(factory, "nobody"), /unknown child: nobody/);
  await assert.rejects(stopChild(factory, "wrong"), /could not stop child "wrong": child "wrong" refused its token/);
  assert.equal(kid.paused, false);
  assert.deepEqual(factory.store.dispatches().map((entry) => [entry.kind, entry.note, entry.by]), [
    ["child", "stopped child kid", "human"],
    ["child", "started child kid", "human"],
    ["child", "could not stop child wrong", "human"],
  ]);
});
