// The parent returns only the sibling's landed snapshot, taken from that
// sibling's own status. Unknown and unreachable siblings are a plain note.

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";

import { siblingLanded } from "./siblings.mjs";

function listen(handler) {
  const server = createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

function factory(url) {
  return {
    config: {
      parent: { url, token_env: "PARENT_FACTORY_TOKEN" },
      env: { PARENT_FACTORY_TOKEN: "parent-secret" },
      cloneDir: "/tmp/reader-clone",
      host: "127.0.0.1",
      port: 9,
      publicHosts: [],
    },
  };
}

test("a sibling's landed path comes from its status, and a missing one is a note", async () => {
  const server = await listen((request, response) => {
    assert.equal(request.headers.authorization, "Bearer parent-secret");
    response.setHeader("content-type", "application/json");
    if (request.url === "/api/children/sib/landed") {
      response.end(JSON.stringify({ path: "/siblings/sib/landed", commit: "abc", host: "other-host", clone: "/siblings/sib/clone", extra: "hidden" }));
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: "no child \"missing\" here" }));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const remote = await siblingLanded(factory(base), "sib");
    assert.match(remote.note, /on other-host/);
    assert.equal(remote.path, undefined, "a remote sibling is not mounted");
    assert.equal(remote.error, undefined, "the build is not failed");
    const missing = await siblingLanded(factory(base), "missing");
    assert.equal(missing.error, "no sibling child \"missing\"");
    assert.equal(missing.note, undefined);
    const none = await siblingLanded({ config: { parent: null, cloneDir: "/tmp/x", env: {} } }, "sib");
    assert.equal(none.error, "no sibling child \"sib\"");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a sibling that is slow to answer is tried again", async () => {
  let hits = 0;
  const server = await listen((request, response) => {
    hits += 1;
    if (hits === 1) {
      request.socket.destroy();
      return;
    }
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ path: "/siblings/sib/landed", commit: "abc", host: "other-host", clone: "/siblings/sib/clone" }));
  });
  try {
    const remote = await siblingLanded(factory(`http://127.0.0.1:${server.address().port}`), "sib");
    assert.equal(hits, 2);
    assert.match(remote.note, /on other-host/);
    assert.equal(remote.error, undefined);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a parent that does not answer is unreachable, as a plain note", async () => {
  const closed = await listen(() => {});
  const port = closed.address().port;
  await new Promise((resolve) => closed.close(resolve));
  const lost = await siblingLanded(factory(`http://127.0.0.1:${port}`), "sib");
  assert.equal(lost.error, "sibling \"sib\" is unreachable");
  assert.equal(lost.note, undefined);
  assert.ok(!lost.error.includes("\n"));
});
