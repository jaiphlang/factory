import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { ActionError } from "../core/errors.mjs";
import { Store } from "../ledger/index.mjs";
import { addChild, children, delegate, pollDelegated, removeChild } from "./delegate.mjs";
import { mergeDecision } from "./gates.mjs";

// A stand-in child factory: it files issues and reports the state the test sets.
// `dropAudit` is an older child that stores an audit source as "human".
// `rejectAudit` is one that refuses the field and files nothing.
const child = { issues: new Map(), requests: [], down: false, holdPost: null, dropAudit: false, rejectAudit: false, loseAnswer: false, next: 0 };
const server = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => (body += chunk));
  request.on("end", () => {
    child.requests.push({ method: request.method, url: request.url, auth: request.headers.authorization ?? "", body });
    response.setHeader("content-type", "application/json");
    if (child.down) return request.socket.destroy();
    if (request.headers.authorization !== "Bearer child-secret") {
      response.statusCode = 401;
      return response.end(JSON.stringify({ error: "token required" }));
    }
    if (request.method === "POST" && request.url === "/api/issues") {
      const file = () => {
        const parsed = JSON.parse(body);
        if (child.rejectAudit && String(parsed.source ?? "").startsWith("audit:")) {
          response.statusCode = 400;
          return response.end(JSON.stringify({ error: "unknown source" }));
        }
        // The child filed the issue and the answer never came back.
        if (child.loseAnswer) {
          const id = `I-${String(++child.next).padStart(4, "0")}`;
          const stored = { id, state: "queued", ...parsed };
          if (child.dropAudit && String(parsed.source ?? "").startsWith("audit:")) stored.source = "human";
          child.issues.set(id, stored);
          return request.socket.destroy();
        }
        const id = `I-${String(++child.next).padStart(4, "0")}`;
        const stored = { id, state: "queued", ...parsed };
        if (child.dropAudit && String(parsed.source ?? "").startsWith("audit:")) stored.source = "human";
        child.issues.set(id, stored);
        response.statusCode = 201;
        response.end(JSON.stringify(stored));
      };
      // The accept is open and the issue is not listed yet.
      if (child.holdPost) return child.holdPost.then(file, () => request.socket.destroy());
      return file();
    }
    const action = request.url.match(/^\/api\/issues\/([^/]+)\/action$/);
    if (request.method === "POST" && action) {
      const issue = child.issues.get(decodeURIComponent(action[1]));
      if (!issue) {
        response.statusCode = 404;
        return response.end(JSON.stringify({ error: "no such issue" }));
      }
      if (JSON.parse(body).action === "reject") child.issues.delete(issue.id);
      return response.end(JSON.stringify({ ...issue, state: "rejected" }));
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
  const issue = await fresh();
  await delegate(factory, issue.id, "web");
  assert.equal(issue.state, "delegated");
  const { at, ...record } = issue.delegated;
  assert.match(at, /^\d{4}-\d\d-\d\dT/, "each delegation records when it was claimed");
  assert.deepEqual(record, { child: "web", issue: "I-0001", state: "queued", error: "" });
  const filed = child.issues.get("I-0001");
  assert.equal(filed.title, "Add a button");
  assert.equal(filed.source, "api");
  assert.match(filed.body, /^Make it blue\.\n\n_Delegated by parent as I-\d+\._$/);
  assert.equal(child.requests.at(-1).auth, "Bearer child-secret");
});

test("an untrusted issue is refused before anything is posted or claimed", async () => {
  const external = { connector: "gh", type: "github", project: "o/r", id: "1", url: "", author: "mallory", trusted: false, reported: "" };
  const outside = await factory.store.createIssue({ title: "From outside", body: "x", external });
  const tainted = await factory.store.createIssue({ title: "Absorbed", body: "x", untrusted: "I-0999" });
  const posts = child.requests.length;
  for (const issue of [outside, tainted]) {
    await assert.rejects(delegate(factory, issue.id, "web"), (error) => error instanceof ActionError && /not trusted/.test(error.message));
    assert.equal(issue.state, "queued");
    assert.equal(issue.delegated ?? null, null);
  }
  assert.equal(child.requests.length, posts);
  const trusted = await factory.store.createIssue({ title: "Trusted outside", body: "x", external: { ...external, trusted: true } });
  await delegate(factory, trusted.id, "web");
  assert.equal(trusted.state, "delegated");
  assert.equal(child.issues.get(trusted.delegated.issue).source, "api");
});

const AUTO = { risk_threshold: 3, auto_land: "low", auto_land_max_lines: 200, sensitive_paths: [] };
const MARK = /is an audit finding\. web cannot record that, so the patch could merge there with no human\. Build it in this factory/;

function childDecision(filed) {
  return mergeDecision(
    { policy: AUTO },
    { id: filed.id, type: "change", source: filed.source, risk: 1, external: null, untrusted: "", audited: "", review: { status: "approve" }, patch: { check: "passed" } },
    { lines: 4, paths: ["src/a.js"] },
  );
}

test("delegating an audit finding files it with the audit source, and the child still waits for a human", async () => {
  const finding = await factory.store.createIssue({ title: "Quote the branch", body: "The name is interpolated.", source: "audit:security_audit" });
  await delegate(factory, finding.id, "web");
  const filed = child.issues.get(finding.delegated.issue);
  assert.equal(filed.source, "audit:security_audit");
  assert.match(filed.body, new RegExp(`_Delegated by parent as ${finding.id}._`));
  const decision = childDecision(filed);
  assert.equal(decision.auto, false);
  assert.match(decision.reasons.join(" "), /it was filed by the security_audit audit, and audit findings need a human to approve the patch/);

  const derived = await factory.store.createIssue({ title: "Part of the finding", body: "Split from it.", source: "human", audited: finding.id });
  await delegate(factory, derived.id, "web");
  const part = child.issues.get(derived.delegated.issue);
  assert.equal(part.source, "audit:security_audit");
  assert.equal(childDecision(part).auto, false);

  const orphan = await factory.store.createIssue({ title: "Origin is gone", body: "Still marked.", source: "human", audited: "I-9999" });
  await delegate(factory, orphan.id, "web");
  const kept = child.issues.get(orphan.delegated.issue);
  assert.equal(kept.source, "audit:I-9999");
  assert.equal(childDecision(kept).auto, false);
});

test("a child that drops or rejects the audit mark is refused, and no unmarked issue is left", async () => {
  const posts = () => child.requests.filter((entry) => entry.method === "POST" && entry.url === "/api/issues");
  const finding = () => factory.store.createIssue({ title: `Audit ${child.next}`, body: "finding", source: "audit:security_audit" });

  child.dropAudit = true;
  try {
    const issue = await finding();
    const before = posts().length;
    await assert.rejects(delegate(factory, issue.id, "web"), (error) => error instanceof ActionError && MARK.test(error.message));
    assert.equal(issue.state, "queued");
    assert.equal(issue.delegated, null);
    assert.match(issue.history.at(-1).note, MARK);
    const sent = posts().slice(before);
    assert.equal(sent.length, 1);
    assert.equal(JSON.parse(sent[0].body).source, "audit:security_audit");
    assert.equal([...child.issues.values()].some((item) => item.title === issue.title), false);
  } finally {
    child.dropAudit = false;
  }

  child.rejectAudit = true;
  try {
    const issue = await finding();
    const before = child.issues.size;
    await assert.rejects(delegate(factory, issue.id, "web"), (error) => error instanceof ActionError && MARK.test(error.message));
    assert.equal(issue.state, "queued");
    assert.match(issue.history.at(-1).note, MARK);
    assert.equal(child.issues.size, before);
  } finally {
    child.rejectAudit = false;
  }
});

test("an issue holding the patch its build asked about is refused before anything is posted", async () => {
  const issue = await fresh("Guessed at the module");
  await factory.store.update(issue, (draft, op) => {
    draft.patch = { stage: "built", check: "passed", paths: ["a.js"] };
    op.transition("needs_info", "agent", "the builder guessed about the requirements");
  });
  const before = child.requests.length;
  await assert.rejects(() => delegate(factory, issue.id, "web"), (error) => error instanceof ActionError && /holds the patch its build made on a guess/.test(error.message));
  assert.equal(child.requests.length, before);
  assert.equal(factory.store.getIssue(issue.id).state, "needs_info");
  assert.equal(factory.store.getIssue(issue.id).delegated, null);
});

test("polling follows the child, and its done moves the issue to review with the summary", async () => {
  const issue = await fresh();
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
  const issue = await fresh("Already built");
  const patch = { id: "old-patch", check: "failed", files: 1, insertions: 2, deletions: 0 };
  await factory.store.update(issue, (draft) => Object.assign(draft, { patch }));
  await delegate(factory, issue.id, "web");
  child.issues.get(issue.delegated.issue).state = "done";
  await pollDelegated(factory);
  assert.equal(issue.state, "review");
  assert.deepEqual(issue.patch, patch);
  assert.equal(issue.delegated.state, "done");
});

test("a child that rejects or fails sends the issue to needs_info with the reason", async () => {
  const rejected = await fresh();
  const failed = await fresh();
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
  const issue = await fresh("Lost the answer");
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
  const issue = await fresh("Never reached");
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
  const issue = await fresh();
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
  const issue = await fresh();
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
  await assert.rejects(delegate(factory, (await fresh()).id, "me"), /is this factory/);
  factory.store.state.children = [{ id: "v6", url: "http://[::1]:7433", token: "" }];
  await assert.rejects(delegate(factory, (await fresh()).id, "v6"), /is this factory/);
  factory.store.state.children = [];
  await assert.rejects(delegate(factory, (await fresh()).id, "nobody"), /unknown child: nobody/);
  const done = await factory.store.transition(await fresh(), "review", "human");
  await assert.rejects(delegate(factory, done.id, "web"), /only an issue waiting for triage or an answer/);
});

async function claimWithoutChildId(title) {
  const issue = await fresh(title);
  await factory.store.update(issue, (draft, op) => {
    draft.delegated = { child: "web", issue: "", state: "", error: "" };
    op.transition("delegated", "human", "delegating to web");
  });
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
  const issue = await fresh("Slow file");
  const pending = delegate(factory, issue.id, "web");
  // The claim is written before the child is asked; let it land.
  await new Promise((resolve) => setImmediate(resolve));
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
  const issue = await fresh("Released during accept");
  const pending = delegate(factory, issue.id, "web");
  // The claim is written before the child is asked; let it land.
  await new Promise((resolve) => setImmediate(resolve));
  try {
    assert.equal(issue.state, "delegated");
    await factory.store.update(issue, (draft, op) => {
      draft.delegated = null;
      op.transition("queued", "factory", "delegation to web did not finish; try again");
    });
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
  const issue = await claimWithoutChildId("Recover me");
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

test("a restart follows an audit finding only when the child kept the mark", async () => {
  const kept = await factory.store.createIssue({ title: "Recover finding", body: "x", source: "audit:security_audit" });
  await factory.store.update(kept, (draft, op) => {
    draft.delegated = { child: "web", issue: "", state: "", error: "" };
    op.transition("delegated", "human", "delegating to web");
  });
  child.issues.set("I-marked", {
    id: "I-marked", title: kept.title, state: "queued", source: "audit:security_audit",
    body: `${kept.body}\n\n_Delegated by parent as ${kept.id}._`,
  });
  await pollDelegated(factory);
  assert.equal(kept.state, "delegated");
  assert.equal(kept.delegated.issue, "I-marked");

  const dropped = await factory.store.createIssue({ title: "Dropped finding", body: "y", source: "audit:docs_parity" });
  await factory.store.update(dropped, (draft, op) => {
    draft.delegated = { child: "web", issue: "", state: "", error: "" };
    op.transition("delegated", "human", "delegating to web");
  });
  child.issues.set("I-bare", {
    id: "I-bare", title: dropped.title, state: "queued", source: "human",
    body: `${dropped.body}\n\n_Delegated by parent as ${dropped.id}._`,
  });
  await pollDelegated(factory);
  assert.equal(dropped.state, "queued");
  assert.equal(dropped.delegated, null);
  assert.match(dropped.history.at(-1).note, MARK);
  assert.equal(child.issues.has("I-bare"), false);
});

test("a lost answer that dropped the audit mark is not recovered as an unmarked issue", async () => {
  const issue = await factory.store.createIssue({ title: "Lost audit answer", body: "y", source: "audit:security_audit" });
  child.loseAnswer = true;
  child.dropAudit = true;
  try {
    await assert.rejects(delegate(factory, issue.id, "web"), /cannot reach child "web"/);
  } finally {
    child.loseAnswer = false;
    child.dropAudit = false;
  }
  assert.equal(issue.state, "delegated");
  assert.equal(issue.delegated.issue, "");
  await pollDelegated(factory);
  assert.equal(issue.state, "queued");
  assert.equal(issue.delegated, null);
  assert.match(issue.history.at(-1).note, MARK);
  assert.equal([...child.issues.values()].some((item) => item.title === issue.title), false);
});

test("a delegation the child never filed returns to waiting", async () => {
  const issue = await claimWithoutChildId("Never filed");
  child.issues.set("I-other", { id: "I-other", title: issue.title, state: "queued", body: "unrelated" });
  await pollDelegated(factory);
  assert.equal(issue.state, "queued");
  assert.equal(issue.delegated, null);
  assert.match(issue.history.at(-1).note, /delegation to web did not finish/);
});

test("a network error while recovering an unfinished delegation keeps it for the next tick", async () => {
  const issue = await claimWithoutChildId("Retry recover");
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

test("children are added and removed in settings and never show their token", async () => {
  await assert.rejects(async () => addChild(factory, { id: "me", url: "http://127.0.0.1:7433", token: "t" }), /is this factory/);
  await assert.rejects(async () => addChild(factory, { id: "web", url: "http://example.test", token: "t" }), /child ids must be unique/);
  await assert.rejects(async () => addChild(factory, { id: "ftp", url: "ftp://example.test", token: "t" }), /http or https/);
  await addChild(factory, { id: "api", url: "https://api.example.test/", token: "s3cret" });
  const listed = children(factory);
  assert.deepEqual(listed.find((entry) => entry.id === "api"), { id: "api", url: "https://api.example.test", source: "settings", token_env: "", token: "set" });
  assert.ok(!JSON.stringify(listed).includes("s3cret"));
  assert.ok(!JSON.stringify(listed).includes("child-secret"));
  await assert.rejects(async () => removeChild(factory, "web"), /set in factory.json/);
  await removeChild(factory, "api");
  assert.ok(!children(factory).some((entry) => entry.id === "api"));
});
