// The workflows' token (config.flowsToken, server/core/api-file.mjs) opens
// only the issue calls a flow needs: filing and reading issues and marking
// an outcome reported. Everything else needs the factory token.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { apiUrl, writeApiFile } from "../core/api-file.mjs";
import { markReported, outcomeMessage, unreported } from "../factory/outcomes.mjs";
import { Store } from "../ledger/index.mjs";
import { createHandler } from "./index.mjs";

const dir = mkdtempSync(join(tmpdir(), "flows-token-"));
const store = new Store(join(dir, "ledger"));
const config = { host: "127.0.0.1", port: 0, publicHosts: [], token: "admin-token", flowsToken: "flows-token", stateDir: dir };
const factory = { baseBranch: "main", store, waitReason: () => null, shippedMarks: () => new Map(), dependentsOf: () => [], shownKeyChanges: (issue) => issue.key_changes ?? null };
factory.unreported = (issue) => unreported(factory, issue);
factory.outcomeMessage = (issue) => outcomeMessage(factory, issue);
factory.markReported = (issue, state) => markReported(factory, issue, state);
const server = createServer(createHandler({ config, store, factory, runs: { keyForRunId: () => null }, repo: {} }, { webDir: dir }));

before(async () => {
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  config.port = server.address().port;
});
after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

async function call(token, method, path, body) {
  const response = await fetch(`http://127.0.0.1:${config.port}/api${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, json: await response.json() };
}

test("the workflows' token files and reads issues and marks an outcome, and nothing else", async () => {
  const external = { type: "tracker", id: "7", url: "https://tracker.test/7", trusted: false, author: "someone", project: "acme" };
  const filed = await call("flows-token", "POST", "/issues", { title: "From a tracker", body: "text", external });
  assert.equal(filed.status, 201);
  assert.equal(filed.json.source, "tracker");
  assert.equal((await call("flows-token", "POST", "/issues", { title: "Again", external })).status, 200, "filed once");
  const listed = await call("flows-token", "GET", "/issues?external=tracker");
  assert.deepEqual(listed.json.issues.map((issue) => issue.id), [filed.json.id]);
  assert.equal((await call("flows-token", "GET", `/issues/${filed.json.id}`)).status, 200);

  const issue = store.getIssue(filed.json.id);
  await store.transition(issue, "rejected", "human", "no");
  const unreported = await call("flows-token", "GET", "/issues?external=tracker&unreported=1");
  assert.equal(unreported.json.issues.length, 1);
  assert.equal(unreported.json.issues[0].outcome, "Jaiph Factory is not working on this issue.", "an untrusted author gets the fixed sentence");
  assert.equal((await call("flows-token", "POST", `/issues/${filed.json.id}/reported`, { state: "done" })).status, 409);
  assert.equal((await call("flows-token", "POST", `/issues/${filed.json.id}/reported`, { state: "rejected" })).status, 200);
  assert.equal((await call("flows-token", "GET", "/issues?external=tracker&unreported=1")).json.issues.length, 0);

  for (const [method, path, body] of [["GET", "/status"], ["POST", "/pause", { paused: true }], ["POST", `/issues/${filed.json.id}/action`, { action: "reopen" }], ["GET", "/schedules"], ["POST", "/files/save", { files: [] }]]) {
    assert.equal((await call("flows-token", method, path, body)).status, 401, `${method} ${path}`);
  }
  assert.equal((await call("wrong", "GET", "/issues")).status, 401);
});

test("the API file holds the address and the workflows' token, readable only by this user", () => {
  const file = writeApiFile(config);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { url: `http://127.0.0.1:${config.port}`, token: "flows-token" });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(apiUrl({ host: "0.0.0.0", port: 7433 }), "http://127.0.0.1:7433");
  assert.equal(apiUrl({ host: "::", port: 7433 }), "http://127.0.0.1:7433");
});
