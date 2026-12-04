// A worker that is down holds only what it serves. With the host worker
// down, agent runs still settle and agent work still starts, while no host
// def (sync, land, ...) is started or read. The real tick, ledger and worker
// routing; only the worker processes are stand-ins.

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Factory } from "../server/factory/index.mjs";
import { Store } from "../server/ledger/index.mjs";
import { Worker, Workers } from "../server/workers/index.mjs";

test("with only the host worker down, agent runs settle and no host def starts", async (t) => {
  const state = mkdtempSync(join(tmpdir(), "factory-hold-"));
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
  const asked = [];
  t.mock.method(Worker.prototype, "invoke", async function (def) {
    invoked.push([this.role, def]);
    return { run_id: `run-${def}` };
  });
  t.mock.method(Worker.prototype, "getRun", async function (id) {
    if (!this.running) throw new Error(`${this.label} is not running`);
    asked.push([this.role, id]);
    return { run_id: id, status: "succeeded", result_text: JSON.stringify({ ok: true }) };
  });
  const workers = new Workers(config);
  workers.host.error = "The host worker could not start: E_PARSE flows/host.jh.";
  workers.host.triedAt = Date.now();
  Object.assign(workers.agent, { url: "http://127.0.0.1:1", child: {}, container: "stand-in" });
  workers.runDocker = async (_args, input) => {
    if (input) for await (const chunk of input) chunk;
    return { ok: true, stdout: "", stderr: "" };
  };

  const store = new Store(join(state, "ledger"));
  await store.addActive({ run_id: "run-selfcheck", def: "selfcheck", role: "agent", by: "startup" });
  await store.addActive({ run_id: "run-sync", def: "sync", role: "host", by: "factory", lane: true });
  await store.createIssue({ title: "Add a line", body: "x" });
  const repo = { head: () => "a".repeat(40), needsSync: () => true, upstreamHead: () => "b".repeat(40), branch: "main", githubProject: () => "" };
  const factory = new Factory({ config, store, workers, runs: {}, repo });

  await factory.tick();
  assert.equal(factory.lastError, "", "nothing failed on the worker that is down");
  assert.deepEqual(asked, [["agent", "run-selfcheck"]], "the agent run settles; the host run waits for its worker");
  assert.equal(store.state.env.ok, true);
  assert.deepEqual(store.state.active.map((entry) => entry.run_id).sort(), ["run-sync", "run-triage"]);
  assert.deepEqual(invoked, [["agent", "triage"]], "agent work starts; no sync while the host worker is down");
  assert.deepEqual(workers.problems().map((problem) => [problem.role, problem.kind]), [["host", "down"]]);
});
