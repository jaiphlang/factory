// A request that spans two children is split into a chain. The second part
// is delegated only after the first has landed in its child. A failure
// holds the second, and the reason is on both.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { Store } from "../ledger/index.mjs";
import { act } from "./actions.mjs";
import { advanceChains, knownChild } from "./chain.mjs";
import { delegate, pollDelegated } from "./delegate.mjs";
import { dependentChoices, dependentsOf, settleDependents } from "./dependents.mjs";
import { dependency, planGate, settleTriage, splitIssue, triageTasks } from "./intake.mjs";
import { backlog, triageContext } from "./stages.mjs";
import { noteWaitReasons } from "./waiting.mjs";

const SECRET = "child-secret";
const plan = "### Goal\nDo it.";
const child = { issues: new Map(), dropTitles: new Set() };
const dirs = [];
const server = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => { body += chunk; });
  request.on("end", () => {
    response.setHeader("content-type", "application/json");
    if (request.headers.authorization !== `Bearer ${SECRET}`) {
      response.statusCode = 401;
      return response.end(JSON.stringify({ error: "token required" }));
    }
    if (request.method === "POST" && request.url === "/api/issues") {
      const parsed = JSON.parse(body);
      if (child.dropTitles.has(parsed.title)) return request.socket.destroy();
      const id = `I-${String(child.issues.size + 1).padStart(4, "0")}`;
      child.issues.set(id, { id, state: "queued", ...parsed });
      response.statusCode = 201;
      return response.end(JSON.stringify(child.issues.get(id)));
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
let childUrl;

before(async () => {
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  childUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.close();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function makeFactory() {
  const dir = mkdtempSync(join(tmpdir(), "factory-chain-"));
  dirs.push(dir);
  const factory = {
    config: {
      project: "parent",
      host: "127.0.0.1",
      port: 9,
      publicHosts: [],
      env: {},
      children: [
        { id: "api", url: childUrl, token: SECRET, token_env: "" },
        { id: "web", url: childUrl, token: SECRET, token_env: "" },
      ],
    },
    policy: { min_safety: 1 },
    store: new Store(dir),
    log() {},
  };
  factory.knownChild = (id) => knownChild(factory, id);
  factory.triageTasks = (result) => triageTasks(factory, result);
  factory.splitIssue = (issue, tasks) => splitIssue(factory, issue, tasks);
  factory.dependency = (id, self) => dependency(factory, id, self);
  factory.planGate = (safety) => planGate(factory, safety);
  factory.delegate = (id, childId) => delegate(factory, id, childId);
  factory.backlog = (issue) => backlog(factory, issue);
  factory.children = () => factory.config.children;
  factory.dependentsOf = (id) => dependentsOf(factory, id);
  factory.dependentChoices = (issue, map) => dependentChoices(factory, issue, map);
  factory.settleDependents = (closed, choices, how) => settleDependents(factory, closed, choices, how);
  return factory;
}

const filed = (title) => [...child.issues.values()].filter((issue) => issue.title === title);

async function span(factory, tasks) {
  const issue = await factory.store.createIssue({ title: "Span the API and the client", body: "Change both." });
  await factory.store.update(issue, (draft) => Object.assign(draft, { state: "triaging" }));
  await settleTriage(factory, factory.store.draft(issue), { status: "split", reason: "API, then the client.", question: "", form: "", tasks });
  const parts = issue.children.map((id) => factory.store.getIssue(id));
  return { issue, parts };
}

test("a request spanning two children is split, and the second part is delegated only after the first has landed", async () => {
  const factory = makeFactory();
  const { issue, parts: [api, web] } = await span(factory, [
    { title: "Change the API", plan, summary: "api", child: "api", safety: "9" },
    { title: "Change the client", plan, summary: "client", child: "web", after: "1", safety: "9" },
  ]);
  assert.equal(issue.state, "split");
  assert.equal(api.child, "api");
  assert.equal(web.child, "web");
  assert.equal(web.after, api.id);
  assert.equal(api.state, "ready");
  assert.equal(web.state, "ready");
  const split = issue.thread.find((entry) => entry.kind === "split");
  assert.match(split.text, new RegExp(`${api.id}: Change the API for api`));
  assert.match(split.text, new RegExp(`${web.id}: Change the client for web, after ${api.id}`));

  const seen = triageContext(factory, await factory.store.createIssue({ title: "Later", body: "x" }));
  assert.match(seen, /Child factories, one repository each: api, web/);
  assert.match(seen, new RegExp(`Chain:\\n- ${api.id} for api \\[ready\\]\\n- ${web.id} for web, after ${api.id} \\[ready\\]`));

  await advanceChains(factory);
  assert.equal(api.state, "delegated");
  assert.equal(api.delegated.child, "api");
  assert.equal(web.state, "ready");
  assert.equal(filed("Change the client").length, 0);
  assert.equal(issue.hold ?? "", "");

  child.issues.get(api.delegated.issue).state = "building";
  await pollDelegated(factory);
  await advanceChains(factory);
  await noteWaitReasons(factory, factory.store.listIssues());
  assert.equal(web.state, "ready");
  assert.equal(web.waiting, `waiting for ${api.id} (delegated)`);
  assert.equal(filed("Change the client").length, 0);

  Object.assign(child.issues.get(api.delegated.issue), { state: "done", commit: "abc123def456" });
  await pollDelegated(factory);
  assert.equal(api.state, "review", "the parent has not accepted the result yet");
  assert.equal(api.delegated.state, "done");
  await advanceChains(factory);
  assert.equal(web.state, "delegated");
  assert.equal(web.delegated.child, "web");
  assert.equal(filed("Change the client").length, 1);
});

test("a failed first part holds the second, with the reason on it and on the parent", async () => {
  const factory = makeFactory();
  const { issue, parts: [api, web] } = await span(factory, [
    { title: "Change the API again", plan, summary: "api", child: "api", safety: "9" },
    { title: "Update the client", plan, summary: "client", child: "web", after: "1", safety: "9" },
  ]);
  await advanceChains(factory);
  child.issues.get(api.delegated.issue).state = "rejected";
  await pollDelegated(factory);
  assert.equal(api.state, "needs_info");
  assert.equal(api.delegated.state, "rejected");

  await advanceChains(factory);
  await noteWaitReasons(factory, factory.store.listIssues());
  const reason = `waiting for ${api.id} (rejected)`;
  assert.equal(web.state, "ready");
  assert.equal(web.waiting, reason);
  assert.equal(web.wait_kind, "blocked");
  assert.equal(issue.hold, reason);
  assert.equal(filed("Update the client").length, 0);

  await advanceChains(factory);
  assert.equal(web.state, "ready");
  assert.equal(filed("Update the client").length, 0);
});

test("a low-safety part waits for plan approval before it is delegated", async () => {
  const factory = makeFactory();
  factory.policy.min_safety = 8;
  const { parts: [api, web] } = await span(factory, [
    { title: "Change the API later", plan, summary: "api", child: "api", safety: "3" },
    { title: "Change the client later", plan, summary: "client", child: "web", after: "1", safety: "3" },
  ]);
  assert.equal(api.state, "plan_review");
  assert.equal(web.state, "plan_review");
  await advanceChains(factory);
  assert.equal(api.state, "plan_review");
  assert.equal(filed("Change the API later").length, 0);
  assert.equal(filed("Change the client later").length, 0);
});

test("untrusted input is not delegated to a child", async () => {
  const factory = makeFactory();
  const issue = await factory.store.createIssue({
    title: "From outside", body: "do it",
    external: { type: "github", id: "1", author: "x", trusted: false, reported: "" },
  });
  await factory.store.update(issue, (draft) => Object.assign(draft, { state: "triaging" }));
  await settleTriage(factory, factory.store.draft(issue), { status: "planned", reason: "", question: "", form: "", tasks: [{ title: "From outside", plan, child: "api", safety: 9 }] });
  assert.equal(issue.child, "");
  assert.match(issue.history.at(-1).note, /untrusted input stays in this factory/);
  await advanceChains(factory);
  assert.equal(issue.state, "ready");
  assert.equal(filed("From outside").length, 0);
});

test("rejecting a part after its child is done holds the next part", async () => {
  const factory = makeFactory();
  const { issue, parts: [api, web] } = await span(factory, [
    { title: "Change the API once", plan, summary: "api", child: "api", safety: "9" },
    { title: "Change the client once", plan, summary: "client", child: "web", after: "1", safety: "9" },
  ]);
  await advanceChains(factory);
  Object.assign(child.issues.get(api.delegated.issue), { state: "done", commit: "abc123def456" });
  await pollDelegated(factory);
  await advanceChains(factory);
  assert.equal(api.state, "review");
  assert.equal(api.delegated.state, "done");
  assert.equal(web.state, "delegated", "the next part is filed once the child is done");
  const remote = web.delegated.issue;

  await act(factory, api.id, "reject", { text: "Not this." });
  assert.equal(api.state, "rejected");
  assert.equal(api.delegated.state, "done", "the child result stays recorded");
  await advanceChains(factory);
  await noteWaitReasons(factory, factory.store.listIssues());
  const reason = `waiting for ${api.id} (rejected)`;
  assert.equal(web.state, "ready");
  assert.equal(web.child, "web");
  assert.equal(web.waiting, reason);
  assert.equal(web.wait_kind, "blocked");
  assert.equal(issue.hold, reason);
  const filedOnce = filed("Change the client once").length;
  await advanceChains(factory);
  assert.equal(web.state, "ready");
  assert.equal(web.delegated.issue, remote);
  assert.equal(filed("Change the client once").length, filedOnce);
  assert.equal(issue.hold, reason);

  await factory.store.transition(api, "done", "human", "result accepted after all");
  await advanceChains(factory);
  assert.equal(web.state, "delegated");
  assert.equal(web.delegated.issue, remote);
  assert.equal(filed("Change the client once").length, filedOnce);
});

test("a lost claim returns a chain part to ready", async () => {
  const factory = makeFactory();
  const { parts: [api, web] } = await span(factory, [
    { title: "Change the API first", plan, summary: "api", child: "api", safety: "9" },
    { title: "Claim dropped", plan, summary: "client", child: "web", after: "1", safety: "9" },
  ]);
  await advanceChains(factory);
  Object.assign(child.issues.get(api.delegated.issue), { state: "done", commit: "abc123def456" });
  await pollDelegated(factory);
  child.dropTitles.add("Claim dropped");
  try {
    await advanceChains(factory);
  } finally {
    child.dropTitles.delete("Claim dropped");
  }
  assert.equal(web.state, "delegated");
  assert.equal(web.delegated.issue, "");
  await pollDelegated(factory);
  assert.equal(web.state, "ready");
  assert.equal(web.delegated, null);
  assert.equal(web.child, "web");
  await advanceChains(factory);
  assert.equal(web.state, "delegated");
  assert.ok(web.delegated.issue);
  assert.equal(filed("Claim dropped").length, 1);
});

test("a child this factory does not have stays here", async () => {
  const factory = makeFactory();
  const issue = await factory.store.createIssue({ title: "Local", body: "here" });
  await factory.store.update(issue, (draft) => Object.assign(draft, { state: "triaging" }));
  await settleTriage(factory, factory.store.draft(issue), { status: "planned", reason: "", question: "", form: "", tasks: [{ title: "Local", plan, child: "nope", safety: 9 }] });
  assert.equal(issue.child, "");
  assert.match(issue.history.at(-1).note, /nope is not a child of this factory, so this part stays here/);
  await advanceChains(factory);
  assert.equal(issue.state, "ready");
});
