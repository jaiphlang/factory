// A worker that does not answer during settle leaves that run active.
// The tick finishes, and later runs still settle.

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Factory } from "../server/factory/index.mjs";
import { Store } from "../server/ledger/index.mjs";
import { Worker, Workers } from "../server/workers/index.mjs";

const OK = { status: "succeeded", result_text: JSON.stringify({ ok: true }) };

async function fixture(t) {
  const state = mkdtempSync(join(tmpdir(), "factory-timeout-"));
  const config = {
    isolation: "docker",
    env: {},
    stateDir: state,
    cloneDir: join(state, "clone"),
    handoffDir: join(state, "handoff"),
    flowsRel: "flows",
    policy: { usage_gate: false, max_runs_per_day: 100, max_parallel_builds: 1 },
    check: "true",
    schedules: [],
    maxConcurrent: 4,
  };
  const invoked = [];
  t.mock.method(Worker.prototype, "invoke", async function (def) {
    invoked.push([this.role, def]);
    return { run_id: `run-${def}` };
  });
  const workers = new Workers(config);
  workers.host.error = "The host worker is down.";
  workers.host.triedAt = Date.now();
  Object.assign(workers.agent, { url: "http://127.0.0.1:9", child: {}, token: "t", container: "stand-in" });
  workers.runDocker = async (_args, input) => {
    if (input) for await (const chunk of input) chunk;
    return { ok: true, stdout: "", stderr: "" };
  };
  const store = new Store(join(state, "ledger"));
  // A new store shares the default active list until this replaces it.
  store.state.active = [];
  await store.addActive({ run_id: "run-slow", def: "build", role: "agent", stage: "build" });
  await store.addActive({ run_id: "run-ok", def: "selfcheck", role: "agent", by: "startup" });
  await store.createIssue({ title: "Add a line", body: "x" });
  const repo = { head: () => "a".repeat(40), needsSync: () => true, upstreamHead: () => "b".repeat(40), branch: "main", githubProject: () => "" };
  const logs = [];
  const factory = new Factory({ config, store, workers, runs: { keyForRunId: () => null }, repo, log: (line) => logs.push(line) });
  return { factory, store, invoked, logs };
}

function answered(store) {
  return store.state.active.map((entry) => entry.run_id);
}

test("a getRun timeout leaves that run active and the tick goes on", async (t) => {
  t.mock.method(globalThis, "fetch", async (url) => {
    const href = String(url);
    if (href.endsWith("/runs/run-slow")) throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    if (href.includes("/runs/")) {
      const id = href.split("/").pop();
      return Response.json({ run_id: id, ...OK });
    }
    throw new Error(`unexpected fetch ${href}`);
  });
  const { factory, store, invoked, logs } = await fixture(t);
  await factory.tick();
  assert.equal(factory.lastError, "");
  assert.equal(factory.lastErrorDetails, "");
  assert.ok(answered(store).includes("run-slow"), "the timed-out run stays active");
  assert.equal(answered(store).includes("run-ok"), false, "a later run still settles");
  assert.equal(store.state.env.ok, true);
  assert.deepEqual(invoked, [["agent", "triage"]], "later work still starts");
  const notes = logs.filter((line) => line.includes("did not answer"));
  assert.equal(notes.length, 1);
  assert.match(notes[0], /GET \/runs\/run-slow/);
});

const REFUSED = () => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });

test("a refused connection from a worker that still answers its health check leaves that run active and the tick goes on", async (t) => {
  t.mock.method(Worker.prototype, "health", async () => ({ ok: true }));
  t.mock.method(Worker.prototype, "getRun", async function (id) {
    if (id === "run-slow") throw REFUSED();
    return { run_id: id, ...OK };
  });
  const { factory, store, invoked, logs } = await fixture(t);
  await factory.tick();
  assert.equal(factory.lastError, "");
  assert.ok(answered(store).includes("run-slow"));
  assert.equal(store.state.env.ok, true);
  assert.deepEqual(invoked, [["agent", "triage"]]);
  assert.equal(logs.filter((line) => line.includes("did not answer")).length, 1);
});

test("a container that refuses connections and fails its health check loses only its own runs; the tick completes", async (t) => {
  t.mock.method(Worker.prototype, "health", async () => null);
  t.mock.method(Worker.prototype, "getRun", async function (id) {
    if (id === "run-slow") throw REFUSED();
    return { run_id: id, ...OK };
  });
  const { factory, store, invoked, logs } = await fixture(t);
  await factory.tick();
  assert.equal(factory.lastError, "");
  assert.equal(answered(store).includes("run-slow"), false, "the lost run is settled, not left active");
  assert.equal(store.state.env.ok, true, "the other run was processed");
  assert.deepEqual(invoked, [["agent", "triage"]], "the tick went on to start work");
  assert.equal(logs.filter((line) => line.includes("did not answer")).length, 1);
});

test("a refused connection from a worker that is starting again leaves that run active", async (t) => {
  t.mock.method(Worker.prototype, "health", async () => null);
  t.mock.method(Worker.prototype, "getRun", async function (id) {
    if (id === "run-slow") throw REFUSED();
    return { run_id: id, ...OK };
  });
  const { factory, store } = await fixture(t);
  factory.workers.agent.restarting = true;
  await factory.tick();
  assert.equal(factory.lastError, "");
  assert.equal(answered(store).includes("run-slow"), true, "the run waits for the worker to come back");
  assert.equal(store.state.env.ok, true, "the other run was processed");
});

test("a worker that is not running during settle leaves that run active", async (t) => {
  t.mock.method(Worker.prototype, "getRun", async function (id) {
    if (id === "run-slow") throw new Error(`${this.label} is not running`);
    return { run_id: id, ...OK };
  });
  const { factory, store, logs } = await fixture(t);
  await factory.tick();
  assert.equal(factory.lastError, "");
  assert.ok(answered(store).includes("run-slow"));
  assert.equal(store.state.env.ok, true);
  assert.equal(logs.filter((line) => line.includes("did not answer")).length, 1);
});

test("a disk error from getRun still fails the tick", async (t) => {
  t.mock.method(Worker.prototype, "getRun", async (id) => {
    if (id === "run-slow") throw new Error("disk full");
    return { run_id: id, ...OK };
  });
  const { factory, store, invoked } = await fixture(t);
  await factory.tick();
  assert.match(factory.lastError, /unexpected error/);
  assert.ok(answered(store).includes("run-slow"));
  assert.ok(answered(store).includes("run-ok"), "the tick stopped before the next run");
  assert.equal(store.state.env, null);
  assert.deepEqual(invoked, []);
});
