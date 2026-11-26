// A worker HTTP call that hits AbortSignal.timeout names who, method and path.
// The signal itself stays at 15 seconds; these tests reject with the same
// TimeoutError that signal produces.

import assert from "node:assert/strict";
import { test } from "node:test";

import { explainError } from "../core/explain.mjs";
import { Worker } from "./worker.mjs";

function worker(role) {
  const client = new Worker({}, role);
  client.url = "http://127.0.0.1:9";
  client.token = "secret";
  return client;
}

test("a timed-out worker call names the method and path", async (t) => {
  const client = worker("agent");
  t.mock.method(globalThis, "fetch", async () => {
    throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
  });
  await assert.rejects(() => client.request("GET", "/runs/run-1"), (error) => {
    assert.equal(error.timeout, true);
    assert.match(error.message, /agent worker \(container\) timed out on GET \/runs\/run-1/);
    assert.equal(error.message.includes("secret"), false);
    const explained = explainError(error.message);
    assert.equal(explained.known, true);
    assert.match(explained.sentence, /agent worker \(container\)/);
    assert.match(explained.sentence, /Check it or restart it/);
    return true;
  });
});

test("a timeout carried as the fetch cause still names the call", async (t) => {
  const client = worker("host");
  t.mock.method(globalThis, "fetch", async () => {
    throw new TypeError("fetch failed", { cause: new DOMException("The operation was aborted due to timeout", "TimeoutError") });
  });
  await assert.rejects(() => client.request("POST", "/sync"), (error) => {
    assert.equal(error.timeout, true);
    assert.match(error.message, /host worker timed out on POST \/sync/);
    assert.equal(explainError(error.message).known, true);
    return true;
  });
});

test("a start that never listens reports that worker's own error", async () => {
  const client = worker("host");
  client.url = "";
  client.error = "The host worker could not start: Unix socket path too long.";
  await assert.rejects(() => client.request("GET", "/healthz"), /Unix socket path too long/);
});

test("an HTTP error from the worker keeps its status line", async (t) => {
  const client = worker("host");
  t.mock.method(globalThis, "fetch", async () => new Response("nope", { status: 500 }));
  await assert.rejects(() => client.request("POST", "/sync"), (error) => {
    assert.equal(error.timeout, undefined);
    assert.match(error.message, /host worker POST \/sync: 500/);
    assert.equal(explainError(error.message).known, false);
    return true;
  });
});
