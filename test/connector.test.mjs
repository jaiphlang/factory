// The connector interface (server/workers/connector.mjs): a run goes through
// settle with a fake connector behind the worker: start, invoke, getRun,
// copy, settle, delete. Nothing but loopback.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { settle } from "../server/factory/settle.mjs";
import { RemoteWorker, Worker, keepsRuns, runsViaApi } from "../server/workers/index.mjs";
import { DockerConnector, ProcessConnector, SshConnector, attachConnector } from "../server/workers/connector.mjs";
import { RemoteRuns } from "../server/workspace/index.mjs";
import { FakeConnector } from "./fake-connector.mjs";

const RUN_ID = "7c1d2e3f-0000-4000-8000-000000000009";
const DIR = "/jaiph-runs/2026-12-03/10-00-00-factory.jh";
const KEY = "2026-12-03~10-00-00-factory.jh";
const base = { env: {}, children: [], home: "/factory", stateDir: "/state", cloneDir: "/state/clone", handoffDir: "/state/handoff", runsDir: "/state/runs", jaiph: ["jaiph"], workerHost: "box" };

test("a run goes through settle with a fake connector behind the worker", async (t) => {
  const state = mkdtempSync(join(tmpdir(), "connector-"));
  const connector = new FakeConnector();
  const worker = new Worker({ ...base, isolation: "docker", workerRuns: "api", runsDir: join(state, "runs") }, "agent");
  const started = await connector.start();
  t.after(() => connector.stop());
  Object.assign(worker, { url: started.url, token: started.token, child: { pid: 0, kill() {} }, connector });
  assert.equal(started.label, "fake worker");
  assert.deepEqual(connector.health(), { up: true });
  assert.equal(keepsRuns(worker), true);
  assert.equal(runsViaApi(worker), true);

  const run = await worker.invoke("build", {}, RUN_ID);
  assert.equal(run.run_id, RUN_ID);
  assert.equal((await worker.getRun(RUN_ID)).status, "running");
  assert.equal(await worker.getRun("nope"), null);

  const hosted = connector.runs.get(RUN_ID);
  hosted.events.push(
    { type: "RUN_START", ts: "2026-12-03T10:00:00.000Z", run_id: RUN_ID, source: "factory.jh" },
    { type: "RUN_END", ts: "2026-12-03T10:00:05.000Z", run_id: RUN_ID, status: "succeeded" },
  );
  hosted.artifacts["changes.patch"] = "diff --git a/a b/a\n";
  Object.assign(hosted.run, { status: "succeeded", run_dir: DIR, result_text: "ok" });

  const runs = new RemoteRuns(join(state, "runs"), null, { cacheDir: join(state, "runs"), workers: { byRun: () => worker }, viaApi: runsViaApi, deletes: keepsRuns, log: () => {} });
  const active = [{ run_id: RUN_ID, role: "agent", def: "build", issue: "I-1", stage: "build" }];
  const issue = { id: "I-1", runs: [{ run_id: RUN_ID }], state: "building" };
  const settled = [];
  const factory = {
    workers: { byRun: () => worker }, runs, log: () => {}, clock: { wall: () => Date.now() },
    store: { state: { active }, removeActive: (id) => active.splice(active.findIndex((item) => item.run_id === id), 1), getIssue: () => issue, saveState: () => {} },
    cutOffByShutdown: () => false, cutOffByFactory: () => false,
    parseResult: (finished) => finished.result_text,
    settleBuild: (_issue, result) => settled.push(result),
  };
  await settle(factory, active[0]);

  assert.deepEqual(settled, ["ok"], "the run settled");
  assert.equal(readFileSync(join(state, "runs", KEY.replace("~", "/"), "artifacts", "changes.patch"), "utf8"), "diff --git a/a b/a\n", "copied through the API");
  assert.ok(existsSync(join(state, "runs", "2026-12-03", "10-00-00-factory.jh", "run_summary.jsonl")));
  await new Promise((done) => setTimeout(done, 50));
  assert.equal(connector.runs.has(RUN_ID), false, "then deleted from the worker");
  assert.ok(connector.calls.includes(`DELETE /runs/${RUN_ID}`));
  await connector.stop({ drain: true });
  assert.deepEqual(connector.stops, [{ drain: true }]);
  assert.equal(connector.health().up, false);
});

test("each connector states what it does with runs, keys and restarts", () => {
  const docker = (workerRuns) => attachConnector(new Worker({ ...base, isolation: "docker", workerRuns }, "agent"));
  assert.ok(docker("api").connector instanceof DockerConnector);
  assert.deepEqual(docker("api").connector.facts, { keepsRuns: true, deletesRuns: true, needsHostKey: false, survivesFactoryRestart: true, sharesRunsDirectory: false });
  assert.equal(docker("mount").connector.facts.sharesRunsDirectory, true);
  assert.equal(runsViaApi(docker("mount")), false);

  const process = attachConnector(new Worker({ ...base, isolation: "host" }, "all"));
  assert.ok(process.connector instanceof ProcessConnector);
  assert.deepEqual(process.connector.facts, { keepsRuns: false, deletesRuns: false, needsHostKey: false, survivesFactoryRestart: false, sharesRunsDirectory: true });

  const ssh = attachConnector(new RemoteWorker({ ...base, isolation: "docker", workerRuns: "api" }));
  assert.ok(ssh.connector instanceof SshConnector);
  assert.equal(ssh.connector.facts.needsHostKey, true);
  assert.equal(keepsRuns(ssh), false, "a remote container's runs are not in a private tmpfs");
  assert.equal(runsViaApi(ssh), true);
  assert.equal(ssh.connector.info().host, "box");
});

test("a connector whose worker is down says why and when it is tried again", () => {
  const worker = attachConnector(new Worker({ ...base, isolation: "docker" }, "agent"));
  Object.assign(worker, { error: "The agent worker (container) could not start.", triedAt: 1000, backoffMs: 5000 });
  assert.deepEqual(worker.connector.health(), { up: false, reason: "The agent worker (container) could not start.", retryAt: 6000 });
});
