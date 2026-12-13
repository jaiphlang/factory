// What waits on a child, and the one action the parent may post. The token
// is sent and then stripped from anything that comes back.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { Store } from "../ledger/index.mjs";
import { actOnChild, waitingIssues } from "./needs.mjs";

const SECRET = "kid-secret-value";
const DOWN_SECRET = "down-secret-value";

function standIn(token) {
  const fake = { requests: [], issues: [], grand: [], fail: 0 };
  fake.server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const url = new URL(request.url, "http://stand-in.local");
      fake.requests.push({ method: request.method, path: url.pathname, body, authorization: request.headers.authorization });
      response.setHeader("content-type", "application/json");
      if (request.headers.authorization !== `Bearer ${token}`) {
        response.statusCode = 401;
        return response.end(JSON.stringify({ error: "token required" }));
      }
      if (fake.fail) {
        response.statusCode = fake.fail;
        return response.end(JSON.stringify({ error: `boom ${token}` }));
      }
      if (request.method === "GET" && url.pathname === "/api/factories") {
        return response.end(JSON.stringify({
          tree: {
            name: "kid", instance: "kid-1", stage: "review", reachable: true, children: [
              { name: "grand", id: "grand", url: "http://grand.example", stage: "plan", reachable: true, children: [] },
            ],
          },
          instance: "kid-1",
        }));
      }
      if (request.method === "GET" && url.pathname === "/api/issues") {
        return response.end(JSON.stringify({ issues: fake.issues, leaked: token }));
      }
      if (request.method === "GET" && url.pathname === "/api/children/grand/issues") {
        return response.end(JSON.stringify({ issues: fake.grand }));
      }
      if (request.method === "POST" && url.pathname.endsWith("/action")) {
        return response.end(JSON.stringify({ id: url.pathname.split("/").at(-2), state: "approved", leaked: token }));
      }
      response.statusCode = 404;
      response.end(JSON.stringify({ error: "no" }));
    });
  });
  return fake;
}

const kid = standIn(SECRET);
const dirs = [];
let closedUrl;

function makeFactory(children) {
  const dir = mkdtempSync(join(tmpdir(), "factory-needs-"));
  dirs.push(dir);
  return {
    config: { project: "parent", host: "127.0.0.1", port: 1, publicHosts: [], env: {}, children },
    store: new Store(dir),
    log: () => {},
  };
}

before(async () => {
  await new Promise((done) => kid.server.listen(0, "127.0.0.1", done));
  kid.url = `http://127.0.0.1:${kid.server.address().port}`;
  const closed = createServer();
  await new Promise((done) => closed.listen(0, "127.0.0.1", done));
  closedUrl = `http://127.0.0.1:${closed.address().port}`;
  await new Promise((done) => closed.close(done));
});

after(() => {
  kid.server.close();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function parent() {
  return makeFactory([
    { id: "kid", url: kid.url, token_env: "", token: SECRET },
    { id: "down", url: closedUrl, token_env: "", token: DOWN_SECRET },
  ]);
}

test("a waiting issue is listed, a quiet one is not, and an unreachable child is not an empty list", async () => {
  kid.issues = [
    { id: "I-0001", title: "Waiting review", state: "review", summary: "ready", priority: "high", updated_at: "t", error: "" },
    { id: "I-0002", title: SECRET, state: "needs_info", summary: "", priority: "", updated_at: "", error: "" },
    { id: "I-0003", title: "Still queued", state: "queued", summary: "", priority: "", updated_at: "" },
  ];
  kid.grand = [{ id: "I-0009", title: "Grand plan", state: "plan_review", summary: "", priority: "", updated_at: "", error: "" }];
  const { children } = await waitingIssues(parent());
  const text = JSON.stringify(children);
  assert.equal(text.includes(SECRET), false);
  assert.equal(text.includes(DOWN_SECRET), false);
  const direct = children.find((child) => child.path === "kid");
  assert.equal(direct.reachable, true);
  assert.deepEqual(direct.issues.map((issue) => issue.id), ["I-0001", "I-0002"]);
  assert.equal(direct.issues[1].title, "…");
  assert.equal(children.find((child) => child.path === "kid/grand").issues[0].title, "Grand plan");
  const down = children.find((child) => child.path === "down");
  assert.equal(down.reachable, false);
  assert.equal("issues" in down, false);
  assert.match(down.error, /cannot reach/);
});

test("approving posts only the action, records it once, and does not return the token", async () => {
  kid.requests = [];
  kid.fail = 0;
  const factory = parent();
  const done = await actOnChild(factory, ["kid", "issues", "I-0001", "action"], { action: "approve" });
  assert.deepEqual(done, { id: "I-0001", state: "approved" });
  const posted = kid.requests.filter((entry) => entry.method === "POST");
  assert.equal(posted.length, 1);
  assert.equal(posted[0].path, "/api/issues/I-0001/action");
  assert.equal(posted[0].authorization, `Bearer ${SECRET}`);
  assert.deepEqual(JSON.parse(posted[0].body), { action: "approve", via: "parent" });
  assert.equal(JSON.stringify(done).includes(SECRET), false);
  const notes = factory.store.dispatches().map((entry) => entry.note);
  assert.deepEqual(notes, ["approved I-0001 on child kid"]);
  assert.equal(notes.join("").includes(SECRET), false);

  const again = factory.store.dispatches().length;
  await actOnChild(factory, ["kid", "children", "grand", "issues", "I-0009", "action"], { action: "approve_plan", via: "parent", text: "fine" });
  const forwarded = kid.requests.filter((entry) => entry.method === "POST").at(-1);
  assert.equal(forwarded.path, "/api/children/grand/issues/I-0009/action");
  assert.deepEqual(JSON.parse(forwarded.body), { action: "approve_plan", via: "parent", text: "fine" });
  assert.equal(factory.store.dispatches().length, again, "a forwarded hop is not a second Activity row");
});

test("a field the parent will not forward is refused with 400 before the child is called", async () => {
  kid.requests = [];
  const factory = parent();
  await assert.rejects(
    actOnChild(factory, ["kid", "issues", "I-0001", "action"], { action: "approve", note: "keep this" }),
    (error) => error.status === 400 && /approve does not take note; use text for a note/.test(error.message) && !error.message.includes("keep this"),
  );
  assert.equal(kid.requests.length, 0, "the child is not called");
});

test("anything but an issue action is refused, and a child error does not carry the token", async () => {
  const factory = parent();
  for (const [segments, body] of [
    [["kid", "issues"], { action: "approve" }],
    [["kid", "issues", "I-0001", "action"], { action: "cancel" }],
    [["kid", "issues", "I-0001", "action"], { action: "retry" }],
    [["kid", "pause"], { action: "approve" }],
    [["kid", "issues", "I-0001", "action"], { action: "send_to_build" }],
  ]) {
    await assert.rejects(actOnChild(factory, segments, body), (error) => error.status === 405 && /read-only/.test(error.message));
  }
  await assert.rejects(actOnChild(factory, ["nobody", "issues", "I-0001", "action"], { action: "approve" }), (error) => error.status === 404);

  kid.fail = 500;
  await assert.rejects(actOnChild(factory, ["kid", "issues", "I-0001", "action"], { action: "approve" }), (error) => {
    assert.equal(error.status, 502);
    assert.equal(String(error.message).includes(SECRET), false);
    assert.match(error.message, /boom/);
    return true;
  });
  kid.fail = 0;
});
