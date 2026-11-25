import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { ActionError } from "../core/errors.mjs";
import { Store } from "../ledger/index.mjs";
import { addChild, children, delegate, pollDelegated, removeChild } from "./delegate.mjs";

// A stand-in child factory: it files issues and reports the state the test sets.
const child = { issues: new Map(), requests: [], down: false, holdPost: null };
const server = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => (body += chunk));
  request.on("end", () => {
    child.requests.push({ method: request.method, url: request.url, auth: request.headers.authorization ?? "" });
    response.setHeader("content-type", "application/json");
    if (child.down) return request.socket.destroy();
    if (request.headers.authorization !== "Bearer child-secret") {
      response.statusCode = 401;
      return response.end(JSON.stringify({ error: "token required" }));
    }
    if (request.method === "POST" && request.url === "/api/issues") {
      const file = () => {
        const id = `I-${String(child.issues.size + 1).padStart(4, "0")}`;
        child.issues.set(id, { id, state: "queued", ...JSON.parse(body) });
        response.statusCode = 201;
        response.end(JSON.stringify(child.issues.get(id)));
      };
      // The accept is open and the issue is not listed yet.
      if (child.holdPost) return child.holdPost.then(file, () => request.socket.destroy());
      return file();
    }
    if (request.method === "GET" && request.url === "/api/issues") {
      const issues = [...child.issues.values()].map(({ id, title, state }) => ({ id, title, state }));
      return response.end(JSON.stringify({ issues }));
    }
    const issue = child.issues.get(decodeURIComponent(request.url.replace("/api/issues/", "")));
    if (request.method === "GET" && issue) return response.end(JSON.stringify(issue));
    response.statusCode = 404;
    return response.end(JSON.stringify({ error: "no such issue" }));
  });
});

const dir = mkdtempSync(join(tmpdir(), "factory-delegate-"));
let factory;

before(async () => {
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${server.address().port}`;
  factory = {
    config: {
      project: "parent",
      host: "127.0.0.1",
      port: 7433,
      publicHosts: [],
      env: { CHILD_TOKEN: "child-secret" },
      children: [{ id: "web", url, token_env: "CHILD_TOKEN", token: "" }, { id: "wrong", url, token_env: "", token: "not-it" }],
    },
    store: new Store(dir),
    log: () => {},
  };
});

after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

const fresh = (title = "Add a button") => factory.store.createIssue({ title, body: "Make it blue." });

test("delegating a waiting issue files it on the child with the token", async () => {
  const issue = fresh();
  await delegate(factory, issue.id, "web");
  assert.equal(issue.state, "delegated");
  assert.deepEqual(issue.delegated, { child: "web", issue: "I-0001", state: "queued", error: "" });
  const filed = child.issues.get("I-0001");
  assert.equal(filed.title, "Add a button");
  assert.match(filed.body, /^Make it blue\.\n\n_Delegated by parent as I-\d+\._$/);
  assert.equal(child.requests.at(-1).auth, "Bearer child-secret");
});

test("an untrusted issue is refused before anything is posted or claimed", async () => {
  const external = { connector: "gh", type: "github", project: "o/r", id: "1", url: "", author: "mallory", trusted: false, reported: "" };
  const outside = factory.store.createIssue({ title: "From outside", body: "x", external });
  const tainted = factory.store.createIssue({ title: "Absorbed", body: "x", untrusted: "I-0999" });
  const posts = child.requests.length;
  for (const issue of [outside, tainted]) {
    await assert.rejects(delegate(factory, issue.id, "web"), (error) => error instanceof ActionError && /not trusted/.test(error.message));
    assert.equal(issue.state, "queued");
    assert.equal(issue.delegated ?? null, null);
  }
  assert.equal(child.requests.length, posts);
  const trusted = factory.store.createIssue({ title: "Trusted outside", body: "x", external: { ...external, trusted: true } });
  await delegate(factory, trusted.id, "web");
  assert.equal(trusted.state, "delegated");
});

test("an issue holding the patch its build asked about is refused before anything is posted", async () => {
  const issue = fresh("Guessed at the module");
  issue.patch = { stage: "built", check: "passed", paths: ["a.js"] };
  factory.store.transition(issue, "needs_info", "agent", "the builder guessed about the requirements");
  const before = child.requests.length;
  await assert.rejects(() => delegate(factory, issue.id, "web"), (error) => error instanceof ActionError && /holds the patch its build made on a guess/.test(error.message));
  assert.equal(child.requests.length, before);
  assert.equal(factory.store.getIssue(issue.id).state, "needs_info");
  assert.equal(factory.store.getIssue(issue.id).delegated, null);
});

test("polling follows the child, and its done moves the issue to review with the summary", async () => {
  const issue = fresh();
  await delegate(factory, issue.id, "web");
  const remote = child.issues.get(issue.delegated.issue);
  remote.state = "building";
  await pollDelegated(factory);
  assert.equal(issue.state, "delegated");
  assert.equal(issue.delegated.state, "building");
  Object.assign(remote, { state: "done", summary: "Added a blue button.", commit: "abcdef1234567890" });
  await pollDelegated(factory);
  assert.equal(issue.state, "review");
  assert.equal(issue.summary, "Added a blue button.");
  assert.match(issue.thread.at(-1).text, /is done as commit abcdef123456\.\n\nAdded a blue button\./);
});

test("a patch already on a queued issue stays when the child is done", async () => {
  const issue = fresh("Already built");
  const patch = { id: "old-patch", check: "failed", files: 1, insertions: 2, deletions: 0 };
  issue.patch = patch;
  await delegate(factory, issue.id, "web");
  child.issues.get(issue.delegated.issue).state = "done";
  await pollDelegated(factory);
  assert.equal(issue.state, "review");
  assert.equal(issue.patch, patch);
  assert.equal(issue.delegated.state, "done");
});

test("a child that rejects or fails sends the issue to needs_info with the reason", async () => {
  const rejected = fresh();
  const failed = fresh();
  await delegate(factory, rejected.id, "web");
  await delegate(factory, failed.id, "web");
  Object.assign(child.issues.get(rejected.delegated.issue), { state: "rejected", thread: [{ by: "human", kind: "rejected", text: "Out of scope here." }] });
  Object.assign(child.issues.get(failed.delegated.issue), { state: "attention", error: "build failed: tests do not pass\nstack" });
  await pollDelegated(factory);
  assert.equal(rejected.state, "needs_info");
  assert.match(rejected.question, /is rejected: Out of scope here\./);
  assert.equal(failed.state, "needs_info");
  assert.match(failed.question, /is attention: build failed: tests do not pass/);
});

test("a network error while filing keeps the claim, and the next tick finds the child issue", async () => {
  const issue = fresh("Lost the answer");
  child.down = true;
  try {
    await assert.rejects(delegate(factory, issue.id, "web"), (error) => {
      assert.ok(error instanceof ActionError);
      assert.match(error.message, /cannot reach child "web"/);
      return true;
    });
  } finally {
    child.down = false;
  }
  assert.equal(issue.state, "delegated");
  assert.equal(issue.delegated.issue, "");
  assert.match(issue.delegated.error, /cannot reach child "web"/);
  child.issues.set("I-kept", {
    id: "I-kept", title: issue.title, state: "queued",
    body: `${issue.body}\n\n_Delegated by parent as ${issue.id}._`,
  });
  await pollDelegated(factory);
  assert.equal(issue.state, "delegated");
  assert.equal(issue.delegated.issue, "I-kept");
  assert.equal(issue.delegated.state, "queued");
  assert.equal(issue.delegated.error, "");
});

test("a network error while filing returns the issue when the child never has it", async () => {
  const issue = fresh("Never reached");
  child.down = true;
  try {
    await assert.rejects(delegate(factory, issue.id, "web"), /cannot reach child "web"/);
  } finally {
    child.down = false;
  }
  assert.equal(issue.state, "delegated");
  await pollDelegated(factory);
  assert.equal(issue.state, "queued");
  assert.equal(issue.delegated, null);
});

test("a network error keeps the state and the poll retries on the next tick", async () => {
  const issue = fresh();
  await delegate(factory, issue.id, "web");
  child.down = true;
  await pollDelegated(factory);
  child.down = false;
  assert.equal(issue.state, "delegated");
  assert.match(issue.delegated.error, /cannot reach child "web"/);
  child.issues.get(issue.delegated.issue).state = "done";
  await pollDelegated(factory);
  assert.equal(issue.state, "review");
  assert.equal(issue.delegated.error, "");
});

test("a bad token is a clear error and leaves the issue waiting", async () => {
  const issue = fresh();
  await assert.rejects(delegate(factory, issue.id, "wrong"), (error) => {
    assert.ok(error instanceof ActionError);
    assert.equal(error.message, 'child "wrong" refused its token; check the token set for it');
    return true;
  });
  assert.equal(issue.state, "queued");
  assert.equal(issue.delegated, null);
});

test("delegation refuses this factory, unknown children and issues no longer waiting", async () => {
  factory.store.state.children = [{ id: "me", url: "http://localhost:7433", token: "" }];
  await assert.rejects(delegate(factory, fresh().id, "me"), /is this factory/);
  factory.store.state.children = [{ id: "v6", url: "http://[::1]:7433", token: "" }];
  await assert.rejects(delegate(factory, fresh().id, "v6"), /is this factory/);
  factory.store.state.children = [];
  await assert.rejects(delegate(factory, fresh().id, "nobody"), /unknown child: nobody/);
  const done = factory.store.transition(fresh(), "review", "human");
  await assert.rejects(delegate(factory, done.id, "web"), /only an issue waiting for triage or an answer/);
});

function claimWithoutChildId(title) {
  const issue = fresh(title);
  issue.delegated = { child: "web", issue: "", state: "", error: "" };
  factory.store.transition(issue, "delegated", "human", "delegating to web");
  return issue;
}

// Holds the child's accept so a tick can run before the issue exists there.
function heldPost() {
  let release;
  const gate = new Promise((done) => { release = done; });
  child.holdPost = gate;
  return () => {
    release();
    child.holdPost = null;
  };
}

test("a tick during the child accept leaves the claim, and the accept then tracks the child", async () => {
  const release = heldPost();
  const issue = fresh("Slow file");
  const pending = delegate(factory, issue.id, "web");
  try {
    await pollDelegated(factory);
    assert.equal(issue.state, "delegated");
    assert.equal(issue.delegated.child, "web");
    assert.equal(issue.delegated.issue, "");
  } finally {
    release();
  }
  await pending;
  assert.equal(issue.state, "delegated");
  assert.match(issue.delegated.issue, /^I-/);
  assert.equal(child.issues.get(issue.delegated.issue).title, "Slow file");
});

test("a child accept that finishes after the claim was released tracks the child again", async () => {
  const release = heldPost();
  const issue = fresh("Released during accept");
  const pending = delegate(factory, issue.id, "web");
  try {
    assert.equal(issue.state, "delegated");
    issue.delegated = null;
    factory.store.transition(issue, "queued", "factory", "delegation to web did not finish; try again");
  } finally {
    release();
  }
  await pending;
  assert.equal(issue.state, "delegated");
  assert.equal(issue.delegated.child, "web");
  assert.match(issue.delegated.issue, /^I-/);
  assert.equal(child.issues.get(issue.delegated.issue).title, "Released during accept");
});

test("a restart before the child issue id is saved finds that issue and follows it", async () => {
  const issue = claimWithoutChildId("Recover me");
  child.issues.set("I-decoy", { id: "I-decoy", title: issue.title, state: "queued", body: "same title, not this delegation" });
  child.issues.set("I-found", {
    id: "I-found", title: issue.title, state: "done", summary: "Recovered.",
    body: `${issue.body}\n\n_Delegated by parent as ${issue.id}._`,
  });
  await pollDelegated(factory);
  assert.equal(issue.delegated.issue, "I-found");
  assert.equal(issue.state, "review");
  assert.equal(issue.summary, "Recovered.");
});

test("a delegation the child never filed returns to waiting", async () => {
  const issue = claimWithoutChildId("Never filed");
  child.issues.set("I-other", { id: "I-other", title: issue.title, state: "queued", body: "unrelated" });
  await pollDelegated(factory);
  assert.equal(issue.state, "queued");
  assert.equal(issue.delegated, null);
  assert.match(issue.history.at(-1).note, /delegation to web did not finish/);
});

test("a network error while recovering an unfinished delegation keeps it for the next tick", async () => {
  const issue = claimWithoutChildId("Retry recover");
  child.down = true;
  try {
    await pollDelegated(factory);
  } finally {
    child.down = false;
  }
  assert.equal(issue.state, "delegated");
  assert.equal(issue.delegated.issue, "");
  assert.match(issue.delegated.error, /cannot reach child "web"/);
  child.issues.set("I-later", {
    id: "I-later", title: issue.title, state: "building",
    body: `${issue.body}\n\n_Delegated by parent as ${issue.id}._`,
  });
  await pollDelegated(factory);
  assert.equal(issue.state, "delegated");
  assert.equal(issue.delegated.issue, "I-later");
  assert.equal(issue.delegated.state, "building");
  assert.equal(issue.delegated.error, "");
});

test("children are added and removed in settings and never show their token", () => {
  assert.throws(() => addChild(factory, { id: "me", url: "http://127.0.0.1:7433", token: "t" }), /is this factory/);
  assert.throws(() => addChild(factory, { id: "web", url: "http://example.test", token: "t" }), /child ids must be unique/);
  assert.throws(() => addChild(factory, { id: "ftp", url: "ftp://example.test", token: "t" }), /http or https/);
  addChild(factory, { id: "api", url: "https://api.example.test/", token: "s3cret" });
  const listed = children(factory);
  assert.deepEqual(listed.find((entry) => entry.id === "api"), { id: "api", url: "https://api.example.test", source: "settings", token_env: "", token: "set" });
  assert.ok(!JSON.stringify(listed).includes("s3cret"));
  assert.ok(!JSON.stringify(listed).includes("child-secret"));
  assert.throws(() => removeChild(factory, "web"), /set in factory.json/);
  removeChild(factory, "api");
  assert.ok(!children(factory).some((entry) => entry.id === "api"));
});
