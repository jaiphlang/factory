// The tree of factories end to end: the test factory is the parent of a
// second, real factory that needs a token. The parent lists it, stops and
// starts it, and the child shows the parent above itself.
//
// The file has a deadline, and on every way out (passed, failed, timed out,
// thrown while the child starts) it kills both factories' jaiph serve and
// their runs: one left running keeps the test process alive for ever.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { start } from "../server/main.mjs";
import { Worker } from "../server/workers/index.mjs";
import { loadBehaviour, loadConfig } from "../server/workspace/index.mjs";
import { api, app, base, newIssue, reap, repo, settings, sleep, useFactory, waitFor } from "./harness.mjs";

useFactory();

const SECRET = "kid-token-not-for-display";
const state = mkdtempSync(join(tmpdir(), "factory-e2e-kid-"));
// Each test, and the whole file, past which it fails instead of waiting.
const TEST_MS = 120_000;
const FILE_MS = 300_000;
const giveUp = (why, ms) => {
  const timer = setTimeout(() => {
    console.error(`factories.test.mjs ${why}; killing its factories' processes`);
    reap([repo, state]);
    process.exit(1);
  }, ms);
  timer.unref();
  return timer;
};
const deadline = giveUp(`did not finish within ${FILE_MS / 1000} s`, FILE_MS);
let kid;
let kidUrl;
let closedUrl;

const kidApi = async (path, body, headers = {}) => {
  const response = await fetch(`${kidUrl}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${SECRET}`, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, json: await response.json() };
};
const tree = async () => (await api("/api/factories")).json;
const kidNode = async () => (await tree()).tree.children.find((node) => node.id === "kid");

// Starts the child once, after the test factory is up.
let ready;
const withKid = () => (ready ??= startKid());

async function startKid() {
  const config = join(state, "factory.json");
  writeFileSync(config, JSON.stringify({ check: "true", parent: { url: base } }));
  kid = await start({ ...process.env, ...settings, FACTORY_WORKSPACE: repo, FACTORY_STATE: state, FACTORY_CONFIG: config, FACTORY_TOKEN: SECRET, FACTORY_PROJECT: "kid-project" });
  kidUrl = `http://127.0.0.1:${kid.config.port}`;
  const closed = createServer();
  await new Promise((done) => closed.listen(0, "127.0.0.1", done));
  closedUrl = `http://127.0.0.1:${closed.address().port}`;
  await new Promise((done) => closed.close(done));
  assert.equal((await api("/api/settings", { add_child: { id: "kid", url: kidUrl, token: SECRET } })).status, 200);
}

// Runs after the test factory's own after hook. A child that never finished
// starting has no handle to stop, so its processes are found by directory.
after(async () => {
  let timer;
  await Promise.race([kid?.stop(), new Promise((done) => { timer = setTimeout(done, 15_000); })]);
  clearTimeout(timer);
  await waitFor("no jaiph serve or run of either factory to be left", () => reap([repo, state]).length === 0, 10_000);
  rmSync(state, { recursive: true, force: true });
  // Whatever still holds the process open now would hold it for ever.
  clearTimeout(deadline);
  giveUp("still had work open 10 s after its last hook", 10_000);
}, { timeout: 60_000 });

test("the tree endpoint and start and stop go through the same guards as other writes", { timeout: TEST_MS }, async () => {
  await withKid();
  assert.equal((await fetch(`${kidUrl}/api/factories`)).status, 401);
  assert.equal((await fetch(`${kidUrl}/api/factories/kid/stop`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 401);
  assert.equal((await api("/api/factories/kid/stop", {}, { origin: "https://evil.example" })).status, 403);
  const form = await fetch(`${base}/api/factories/kid/stop`, { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" });
  assert.equal(form.status, 415);
  assert.equal(kid.factory.paused, false);
});

test("the parent lists the child with its stage, and the child shows the parent above itself", { timeout: TEST_MS }, async () => {
  await withKid();
  const here = await tree();
  assert.equal(here.tree.instance, here.instance);
  assert.equal(here.tree.name, app.config.project);
  const node = here.tree.children.find((entry) => entry.id === "kid");
  assert.equal(node.name, "kid-project");
  assert.equal(node.url, kidUrl);
  assert.equal(node.reachable, true);
  assert.ok(["triage", "plan", "build", "review", "idle"].includes(node.stage), node.stage);
  assert.ok(!JSON.stringify(here).includes(SECRET));

  const there = (await kidApi("/api/factories")).json;
  assert.equal(there.tree.name, app.config.project);
  assert.equal(there.tree.url, base);
  const self = there.tree.children.find((entry) => entry.instance === there.instance);
  assert.equal(self.name, "kid-project");
  assert.equal(self.id, "kid");
});

test("stop pauses the child and keeps its data and the parent's delegated issue; start resumes it", { timeout: TEST_MS }, async () => {
  await withKid();
  await api("/api/pause", { paused: true });
  const delegated = await newIssue("Work for the kid", "Do it there.");
  const sent = await api(`/api/issues/${delegated.id}/delegate`, { child: "kid" });
  assert.equal(sent.status, 200, JSON.stringify(sent.json));

  const stopped = await api("/api/factories/kid/stop", {});
  assert.equal(stopped.status, 200, JSON.stringify(stopped.json));
  assert.equal(stopped.json.child.stage, "stopped");
  assert.equal(kid.factory.paused, true);
  assert.equal((await kidNode()).stage, "stopped");
  const again = await api("/api/factories/kid/stop", {});
  assert.equal(again.status, 409);
  assert.match(again.json.error, /already stopped/);

  await api("/api/pause", { paused: false });
  const child = await kidApi(`/api/issues/${sent.json.delegated.issue}`);
  assert.equal(child.status, 200, "the child's issue is still there");
  // A few ticks later the parent still follows the child's issue.
  await sleep(app.config.tickMs * 4);
  const kept = (await api(`/api/issues/${delegated.id}`)).json;
  assert.equal(kept.state, "delegated");
  assert.equal(kept.delegated.error ?? "", "");

  const started = await api("/api/factories/kid/start", {});
  assert.equal(started.status, 200, JSON.stringify(started.json));
  assert.notEqual(started.json.child.stage, "stopped");
  assert.equal(kid.factory.paused, false);
  assert.equal((await api("/api/factories/kid/start", {})).status, 409);

  const { events } = (await api("/api/activity")).json;
  const texts = events.map((event) => event.text);
  assert.ok(texts.includes("stopped child kid"));
  assert.ok(texts.includes("started child kid"));
});

test("a child that does not answer shows as stopped, and cannot be started", { timeout: TEST_MS }, async () => {
  await withKid();
  await api("/api/settings", { add_child: { id: "gone", url: closedUrl, token: "" } });
  try {
    const node = (await tree()).tree.children.find((entry) => entry.id === "gone");
    assert.equal(node.stage, "stopped");
    assert.equal(node.reachable, false);
    const refused = await api("/api/factories/gone/start", {});
    assert.equal(refused.status, 409);
    assert.match(refused.json.error, /could not start child "gone": cannot reach/);
    assert.equal((await api("/api/factories/nobody/stop", {})).status, 409);
  } finally {
    await api("/api/settings", { remove_child: "gone" });
  }
});

test("the parent in factory.json is validated like a child, and its token stays out of the worker", { timeout: TEST_MS }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-parent-"));
  try {
    const file = join(dir, "factory.json");
    const load = (parent) => {
      writeFileSync(file, JSON.stringify({ parent }));
      return loadBehaviour(loadConfig({ FACTORY_WORKSPACE: dir, FACTORY_CONFIG: file }));
    };
    assert.equal(load(undefined).parent, null);
    assert.throws(() => load("http://top.test"), /parent is an object/);
    assert.throws(() => load({ url: "file:///etc/passwd" }), /parent url must be an http or https address/);
    assert.throws(() => load({ url: "http://top.test", token: "secret" }), /parent cannot store its token in factory.json/);
    assert.deepEqual(load({ url: "http://top.test/", token_env: "TOP_TOKEN" }).parent, { url: "http://top.test", token_env: "TOP_TOKEN", token: "" });

    const config = { ...app.config, env: { TOP_TOKEN: "secret", PATH: "/bin" }, children: [], parent: { url: "http://top.test", token_env: "TOP_TOKEN", token: "" } };
    const local = new Worker(config, "all").localCommand();
    assert.equal(local.env.TOP_TOKEN, undefined);
    assert.equal(local.env.PATH, "/bin");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
