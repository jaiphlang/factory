// The tick hands every free agent slot to the picker: no slot is kept for
// triage, and freed slots go round the stages. The real tick, ledger and
// worker routing; only the worker processes are stand-ins.

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Factory } from "../server/factory/index.mjs";
import { Store } from "../server/ledger/index.mjs";
import { Worker, Workers } from "../server/workers/index.mjs";

test("demo factory: the tick fills every slot by the picker, with none reserved for triage", async (t) => {
  const state = mkdtempSync(join(tmpdir(), "factory-slots-"));
  const config = {
    isolation: "docker",
    demo: true,
    env: {},
    stateDir: state,
    cloneDir: join(state, "clone"),
    handoffDir: join(state, "handoff"),
    flowsRel: "flows",
    policy: { usage_gate: false, max_runs_per_day: 100, max_parallel_builds: 4, max_agents: 4 },
    check: "true",
    schedules: [],
    maxConcurrent: 4,
  };
  const invoked = [];
  t.mock.method(Worker.prototype, "invoke", async function (def, args) {
    invoked.push(`${def} ${args.id}`);
    return { run_id: `run-${args.id}` };
  });
  t.mock.method(Worker.prototype, "getRun", async (id) => ({ run_id: id, status: "running" }));
  const workers = new Workers(config);
  // The host worker is down, so nothing syncs or lands; agent work still runs.
  workers.host.error = "The host worker is a stand-in.";
  workers.host.triedAt = Date.now();
  Object.assign(workers.agent, { url: "http://127.0.0.1:1", child: {}, container: "stand-in" });
  workers.runDocker = async (_args, input) => {
    if (input) for await (const chunk of input) chunk;
    return { ok: true, stdout: "", stderr: "" };
  };

  const store = new Store(join(state, "ledger"));
  const issue = (title, fields) => {
    const created = store.createIssue({ title, body: "x" });
    Object.assign(created, { plan: "do it", ...fields });
    store.saveIssue(created);
    return created;
  };
  const building = ["one", "two", "three"].map((title) => issue(`Build ${title}`, { state: "building" }));
  for (const held of building) store.addActive({ run_id: `run-${held.id}`, def: "build", role: "agent", issue: held.id, stage: "build" });
  const ready = [issue("Ready four", { state: "ready" }), issue("Ready five", { state: "ready" })];
  const repo = { head: () => "a".repeat(40), needsSync: () => false, upstreamHead: () => "a".repeat(40), branch: "main", githubProject: () => "" };
  const factory = new Factory({ config, store, workers, runs: {}, repo });

  await factory.tick(new Date("2026-11-25T10:00:00Z"));
  assert.equal(factory.lastError, "");
  assert.deepEqual(invoked, [`build ${ready[0].id}`], "three builds run and a fourth takes the last slot: nothing is kept back");

  const queued = issue("Queued six", { state: "queued" });
  await factory.tick(new Date("2026-11-25T10:00:05Z"));
  assert.equal(invoked.length, 1, "every slot is in use");
  assert.match(store.getIssue(queued.id).waiting, /^waiting for an agent slot: 4 of 4 in use by /);

  // A build finishes with a patch: the freed slot goes to the next stage in
  // turn after build, the review, ahead of the older triage.
  store.removeActive(`run-${building[0].id}`);
  Object.assign(store.getIssue(building[0].id), { state: "built", patch: { base_sha: "a".repeat(40), check: "passed" } });
  store.saveIssue(store.getIssue(building[0].id));
  await factory.tick(new Date("2026-11-25T10:00:10Z"));
  assert.deepEqual(invoked.slice(1), [`review ${building[0].id}`]);

  store.removeActive(`run-${building[1].id}`);
  store.getIssue(building[1].id).state = "done";
  store.saveIssue(store.getIssue(building[1].id));
  await factory.tick(new Date("2026-11-25T10:00:15Z"));
  assert.deepEqual(invoked.slice(2), [`triage ${queued.id}`], "then round to triage, before the second ready build");
  assert.equal(store.getIssue(queued.id).waiting, undefined, "the note is cleared once it starts");
});
