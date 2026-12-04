// The connector interface (server/workers/connector.mjs): a run goes through
// settle with a fake connector behind the worker: start, invoke, getRun,
// copy, settle, delete. Nothing but loopback.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { test } from "node:test";

import { settle } from "../server/factory/settle.mjs";
import { RemoteWorker, Worker, Workers, keepsRuns, runsViaApi } from "../server/workers/index.mjs";
import { DockerConnector, ProcessConnector, SshConnector, attachConnector } from "../server/workers/connector.mjs";
import { RemoteRuns } from "../server/workspace/index.mjs";
import { FakeConnector } from "./fake-connector.mjs";
import { updateInPlace } from "../server/core/recipe.mjs";

const RUN_ID = "7c1d2e3f-0000-4000-8000-000000000009";
const DIR = "/jaiph-runs/2026-12-03/10-00-00-factory.jh";
const KEY = "2026-12-03~10-00-00-factory.jh-7c1d2e3f";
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
  // settle starts the release without waiting for it: wait on that one.
  const releases = [];
  const release = runs.release.bind(runs);
  runs.release = (...args) => {
    const done = release(...args);
    releases.push(done);
    return done;
  };
  const active = [{ run_id: RUN_ID, role: "agent", def: "build", issue: "I-1", stage: "build" }];
  const issue = { id: "I-1", runs: [{ run_id: RUN_ID }], state: "building" };
  const settled = [];
  const factory = {
    workers: { byRun: () => worker }, runs, log: () => {}, clock: { wall: () => Date.now() },
    store: { state: { active }, removeActive: (id) => active.splice(active.findIndex((item) => item.run_id === id), 1), getIssue: () => issue, saveState: () => {}, update(ref, recipe, options) { return updateInPlace((id) => this.getIssue(id), ref, recipe, options); }, draft(ref) { return typeof ref === "string" ? this.getIssue(ref) : ref; }, },
    cutOffByShutdown: () => false, cutOffByFactory: () => false,
    parseResult: (finished) => finished.result_text,
    settleBuild: (_issue, result) => settled.push(result),
  };
  await settle(factory, active[0]);

  assert.deepEqual(settled, ["ok"], "the run settled");
  assert.equal(readFileSync(join(state, "runs", KEY.replace("~", "/"), "artifacts", "changes.patch"), "utf8"), "diff --git a/a b/a\n", "copied through the API");
  assert.ok(existsSync(join(state, "runs", "2026-12-03", "10-00-00-factory.jh-7c1d2e3f", "run_summary.jsonl")));
  assert.equal(releases.length, 1, "settle released the run");
  assert.equal(await releases[0], true);
  assert.equal(connector.runs.has(RUN_ID), false, "then deleted from the worker");
  assert.ok(connector.calls.includes(`DELETE /runs/${RUN_ID}`));
  await connector.stop({ drain: true });
  assert.deepEqual(connector.stops, [{ drain: true }]);
  assert.equal(connector.health().up, false);
});

test("each connector states what it does with runs, keys and restarts", () => {
  const docker = (workerRuns) => attachConnector(new Worker({ ...base, isolation: "docker", workerRuns }, "agent"));
  assert.ok(docker("api").connector instanceof DockerConnector);
  assert.deepEqual(docker("api").connector.facts, { keepsRuns: true, deletesRuns: true, needsHostKey: false, survivesFactoryRestart: true, sharesRunsDirectory: false, overNetwork: false, freshOnChange: true });
  assert.equal(docker("mount").connector.facts.sharesRunsDirectory, true);
  assert.equal(runsViaApi(docker("mount")), false);

  const process = attachConnector(new Worker({ ...base, isolation: "host" }, "all"));
  assert.ok(process.connector instanceof ProcessConnector);
  assert.deepEqual(process.connector.facts, { keepsRuns: false, deletesRuns: false, needsHostKey: false, survivesFactoryRestart: false, sharesRunsDirectory: true, overNetwork: false, freshOnChange: false });

  const ssh = attachConnector(new RemoteWorker({ ...base, isolation: "docker", workerRuns: "api" }));
  assert.ok(ssh.connector instanceof SshConnector);
  assert.equal(ssh.connector.facts.needsHostKey, true);
  assert.equal(ssh.connector.facts.overNetwork, true);
  assert.equal(ssh.connector.facts.freshOnChange, true);
  assert.equal(keepsRuns(ssh), false, "a remote container's runs are not in a private tmpfs");
  assert.equal(runsViaApi(ssh), true);
  assert.equal(ssh.connector.info().host, "box");
});

test("a connector whose worker is down says why and when it is tried again", () => {
  const worker = attachConnector(new Worker({ ...base, isolation: "docker" }, "agent"));
  Object.assign(worker, { error: "The agent worker (container) could not start.", triedAt: 1000, backoffMs: 5000 });
  assert.deepEqual(worker.connector.health(), { up: false, reason: "The agent worker (container) could not start.", retryAt: 6000 });
});

test("a retry asked for (triedAt 0) is due now, not after the backoff", () => {
  const worker = attachConnector(new Worker({ ...base, isolation: "docker" }, "agent"));
  Object.assign(worker, { error: "The agent worker (container) could not start.", triedAt: 0, backoffMs: 5000 });
  const before = Date.now();
  const { up, retryAt } = worker.connector.health();
  assert.equal(up, false);
  assert.ok(retryAt >= before && retryAt <= Date.now(), "due at once");
});

// A container as Workers holds it: Docker calls are recorded; `live` lists the runs in flight.
function drained({ live = [] } = {}) {
  const docker = [];
  const worker = new Worker({ ...base, isolation: "docker" }, "agent");
  const stops = [];
  Object.assign(worker, { container: "jaiph-factory-aa", stop: async (options) => { stops.push(options); } });
  const ctx = {
    runDocker: async (args) => { docker.push(args); return { ok: true, stdout: "", stderr: "" }; },
    log: () => {}, activeRuns: () => live, byRun: () => worker,
  };
  attachConnector(worker, ctx);
  return { worker, docker, stops };
}

test("stop with drain stops an idle container through Docker, then ends its client", async () => {
  const { worker, docker, stops } = drained();
  await worker.connector.stop({ drain: true });
  assert.equal(docker[0][0], "stop");
  assert.ok(docker[0].includes("jaiph-factory-aa"));
  assert.deepEqual(stops, [{ escalate: false }]);
});

test("stop with drain only releases a container that holds a live run", async () => {
  const { worker, docker, stops } = drained({ live: [{ run_id: RUN_ID, role: "agent" }] });
  await worker.connector.stop({ drain: true });
  assert.deepEqual(docker, [], "Docker is not asked to stop it");
  assert.deepEqual(stops, [{ release: true }]);
});

test("stop without drain, and an ssh worker, just stop the worker", async () => {
  const plain = drained();
  await plain.worker.connector.stop();
  assert.deepEqual([plain.docker, plain.stops], [[], [undefined]]);
  const ssh = attachConnector(new RemoteWorker({ ...base, isolation: "docker" }));
  const stops = [];
  Object.assign(ssh, { container: "jaiph-factory-bb", stop: async (options) => { stops.push(options); } });
  await ssh.connector.stop({ drain: true });
  assert.deepEqual(stops, [undefined]);
});

function recordingGate(calls) {
  return {
    suspect: false,
    call: async (args, options = {}) => {
      calls.push(args);
      if (options.input) for await (const chunk of options.input) chunk;
      return { ok: true, stdout: "", stderr: "" };
    },
  };
}

test("docker put extracts a tar as root into /inputs/<name>, and remove does too", async () => {
  const dir = mkdtempSync(join(tmpdir(), "put-docker-"));
  writeFileSync(join(dir, "I-1.patch"), "diff\n");
  const calls = [];
  const worker = new Worker({ ...base, isolation: "docker" }, "agent");
  worker.container = "jaiph-factory-aa";
  worker.gate = recordingGate(calls);
  attachConnector(worker);
  assert.ok(worker.connector instanceof DockerConnector);
  await worker.connector.put("handoff", dir);
  const tar = calls.find((args) => args.includes("tar"));
  assert.equal(tar[0], "exec");
  assert.ok(tar.includes("-i"));
  assert.equal(tar[tar.indexOf("-u") + 1], "0");
  assert.ok(tar.includes("-x"));
  assert.equal(tar[tar.indexOf("-C") + 1], "/inputs/handoff");
  const shells = calls.filter((args) => args.includes("-c")).map((args) => args[args.indexOf("-c") + 1]);
  assert.ok(shells[0].indexOf('chmod -R u+w "/inputs/$name"') < shells[0].indexOf('rm -rf'), "prep restores owner write before it deletes");
  assert.ok(shells[1].includes("chmod -R u+w /handoff"), "seal can replace /handoff");
  const guard = shells.find((script) => script.includes("probe"));
  assert.match(guard, /test "\$\(cat \/handoff\/\.sealed\)" = sealed/);
  assert.equal(calls.find((args) => args.includes(guard)).includes("-u"), false, "the guard runs as the agent user");
  assert.match(shells[0], /\[ "\$mode" != overlay \]/);
  assert.match(shells[1], /\[ "\$mode" != overlay \]/);
  calls.length = 0;
  await worker.connector.put("handoff", dir, "overlay");
  const overlayShells = calls.filter((args) => args.at(-1) === "overlay");
  assert.equal(overlayShells.length, 2, "prep and seal are told to overlay");
  for (const args of overlayShells) assert.equal(args[args.indexOf("-u") + 1], "0");
  calls.length = 0;
  await worker.connector.remove("handoff");
  assert.equal(calls[0][0], "exec");
  assert.equal(calls[0][calls[0].indexOf("-u") + 1], "0");
  const drop = calls[0][calls[0].indexOf("-c") + 1];
  assert.ok(drop.indexOf("chmod -R u+w") < drop.indexOf("rm -rf"));
  await assert.rejects(() => worker.connector.put("../x", dir), /Cannot put files/);
});

test("the process connector replaces a read-only copy and remove leaves the source", async () => {
  const state = mkdtempSync(join(tmpdir(), "put-process-"));
  const source = join(state, "handoff");
  mkdirSync(source);
  writeFileSync(join(source, "a.txt"), "one\n");
  const worker = attachConnector(new Worker({ ...base, isolation: "host", stateDir: state, handoffDir: source }, "all"));
  assert.ok(worker.connector instanceof ProcessConnector);
  await worker.connector.put("handoff", source);
  const dest = join(state, "inputs", "handoff", "a.txt");
  assert.equal(readFileSync(dest, "utf8"), "one\n");
  assert.equal(statSync(dest).mode & 0o222, 0, "the copy is not writable");
  assert.equal(statSync(join(state, "inputs", "handoff")).mode & 0o222, 0, "the directory is not writable");
  writeFileSync(join(source, "b.txt"), "two\n");
  rmSync(join(source, "a.txt"));
  await worker.connector.put("handoff", source);
  assert.equal(existsSync(dest), false, "put replaces the older copy");
  assert.equal(readFileSync(join(state, "inputs", "handoff", "b.txt"), "utf8"), "two\n");
  const extra = join(state, "extra");
  mkdirSync(extra);
  writeFileSync(join(extra, "c.txt"), "three\n");
  await worker.connector.put("handoff", extra, "overlay");
  assert.equal(readFileSync(join(state, "inputs", "handoff", "b.txt"), "utf8"), "two\n", "overlay keeps the file already there");
  assert.equal(readFileSync(join(state, "inputs", "handoff", "c.txt"), "utf8"), "three\n", "overlay adds the new file");
  assert.equal(statSync(join(state, "inputs", "handoff", "c.txt")).mode & 0o222, 0, "overlay seals again");
  await worker.connector.remove("handoff");
  assert.equal(existsSync(join(state, "inputs", "handoff")), false);
  assert.equal(readFileSync(join(source, "b.txt"), "utf8"), "two\n", "the factory's own files stay");
});

test("a stop deletes the host handoff copy so the state directory can be removed", async () => {
  const state = mkdtempSync(join(tmpdir(), "put-stop-"));
  const source = join(state, "handoff");
  mkdirSync(source);
  writeFileSync(join(source, "I-0001.patch"), "diff\n");
  const workers = new Workers({ ...base, workerHost: "", isolation: "host", stateDir: state, handoffDir: source }, () => {});
  await workers.agent.connector.put("handoff", source);
  const dest = join(state, "inputs", "handoff");
  assert.equal(statSync(dest).mode & 0o222, 0, "sealed while the run is in flight");
  await workers.stop();
  assert.equal(existsSync(dest), false, "stop deletes the sealed copy a killed run would leave");
  assert.equal(readFileSync(join(source, "I-0001.patch"), "utf8"), "diff\n", "the factory's own files stay");
  rmSync(state, { recursive: true, force: true });
});

function sshStream(calls) {
  return (args) => {
    calls.push(args);
    let onExit = () => {};
    const stdin = new Writable({
      write(_chunk, _enc, done) { done(); },
      final(done) { done(); onExit(0); },
    });
    const stderr = new Writable({ write(_chunk, _enc, done) { done(); } });
    return { stdin, stderr, on(event, fn) { if (event === "exit") onExit = fn; return this; } };
  };
}

test("ssh put tars into the container as root, and a process copy replaces read-only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "put-ssh-"));
  writeFileSync(join(dir, "a.txt"), "a\n");
  const dockerCalls = [];
  const docker = attachConnector(new RemoteWorker({ ...base, isolation: "docker" }));
  docker.container = "jaiph-factory-bb";
  docker.ssh = async (args) => { dockerCalls.push(args); return { ok: true, stdout: "", stderr: "" }; };
  docker.sshStream = sshStream(dockerCalls);
  assert.ok(docker.connector instanceof SshConnector);
  await docker.connector.put("handoff", dir);
  const tar = dockerCalls.find((args) => args.includes("tar"));
  assert.equal(tar[0], "docker");
  assert.ok(tar.includes("exec") && tar.includes("-i"));
  assert.equal(tar[tar.indexOf("-u") + 1], "0");
  assert.equal(tar[tar.indexOf("-C") + 1], "/inputs/handoff");
  dockerCalls.length = 0;
  await docker.connector.remove("handoff");
  assert.equal(dockerCalls[0][dockerCalls[0].indexOf("-u") + 1], "0");

  const copies = [];
  const removed = [];
  const process = attachConnector(new RemoteWorker({ ...base, isolation: "host" }));
  process.base = "/home/build/.jaiph-factory/abc";
  process.copy = async (source, target, mode) => { copies.push({ source, target, mode }); };
  process.ssh = async (args) => { removed.push(args); return { ok: true, stdout: "", stderr: "" }; };
  await process.connector.put("handoff", dir);
  assert.deepEqual(copies, [{ source: dir, target: "/home/build/.jaiph-factory/abc/handoff", mode: "replace" }]);
  await process.connector.put("handoff", dir, "overlay");
  assert.deepEqual(copies.at(-1), { source: dir, target: "/home/build/.jaiph-factory/abc/handoff", mode: "overlay" });
  assert.match(removed.at(-1).join(" "), /chmod -R a-w/, "an overlay put seals");
  await process.connector.remove("handoff");
  assert.deepEqual(removed.at(-1), ["rm", "-rf", "/home/build/.jaiph-factory/abc/handoff"]);
});

test("a run reads its handoff patch at /handoff, and a failed run removes the files", async (t) => {
  const state = mkdtempSync(join(tmpdir(), "handoff-run-"));
  const handoffDir = join(state, "handoff");
  mkdirSync(handoffDir);
  writeFileSync(join(handoffDir, "I-1.patch"), "diff\n");
  const connector = new FakeConnector();
  const started = await connector.start();
  t.after(() => connector.stop());
  const workers = new Workers({ ...base, isolation: "docker", stateDir: state, handoffDir, runsDir: join(state, "runs") }, () => {});
  const worker = workers.agent;
  Object.assign(worker, { url: started.url, token: started.token, child: { pid: 0, kill() {} } });
  worker.connector = connector;
  const run = await workers.invoke("build", { prior_patch: "/handoff/I-1.patch" }, "build-key");
  assert.deepEqual(connector.puts, [{ name: "handoff", dir: handoffDir, mode: "replace" }]);
  assert.equal(JSON.parse(connector.bodies[0]).prior_patch, "/handoff/I-1.patch", "the run still reads /handoff");
  assert.equal(run.run_id, "build-key");
  const second = await workers.invoke("review", { patch: "/handoff/I-1.patch" }, "review-key");
  assert.equal(connector.puts[1].mode, "overlay", "a run that starts while another holds the handoff adds files");
  await workers.releaseRun(run.run_id);
  assert.deepEqual(connector.removes, [], "the other run still needs the files");
  await workers.releaseRun(second.run_id);
  assert.deepEqual(connector.removes, ["handoff"]);
});

test("while one run holds the handoff, the next adds its file and both stay until the last ends", async (t) => {
  const state = mkdtempSync(join(tmpdir(), "handoff-overlay-"));
  const handoffDir = join(state, "handoff");
  mkdirSync(handoffDir);
  writeFileSync(join(handoffDir, "I-1.patch"), "diff\n");
  const connector = new FakeConnector();
  const started = await connector.start();
  t.after(() => connector.stop());
  const workers = new Workers({ ...base, isolation: "docker", stateDir: state, handoffDir, runsDir: join(state, "runs") }, () => {});
  Object.assign(workers.agent, { url: started.url, token: started.token, child: { pid: 0, kill() {} }, connector });
  const held = join(connector.root, "handoff", "I-1.patch");
  const added = join(connector.root, "handoff", "I-2.patch");
  const runA = await workers.invoke("build", { prior_patch: "/handoff/I-1.patch" }, "run-a");
  assert.equal(readFileSync(held, "utf8"), "diff\n");
  rmSync(join(handoffDir, "I-1.patch"));
  writeFileSync(join(handoffDir, "I-2.patch"), "new\n");
  const runB = await workers.invoke("review", { patch: "/handoff/I-2.patch" }, "run-b");
  assert.equal(connector.puts.at(-1).mode, "overlay");
  assert.equal(readFileSync(held, "utf8"), "diff\n", "the first run still reads its file");
  assert.equal(readFileSync(added, "utf8"), "new\n", "the second run sees its file and the first");
  await workers.releaseRun(runA.run_id);
  assert.equal(readFileSync(held, "utf8"), "diff\n", "one run ending leaves both files");
  assert.equal(readFileSync(added, "utf8"), "new\n");
  assert.deepEqual(connector.removes, []);
  await workers.releaseRun(runB.run_id);
  assert.equal(existsSync(join(connector.root, "handoff")), false, "the files go when the last run ends");
  assert.deepEqual(connector.removes, ["handoff"]);
});

test("an overlay put waits until a replace on that worker has finished", async (t) => {
  const state = mkdtempSync(join(tmpdir(), "handoff-queue-"));
  const handoffDir = join(state, "handoff");
  mkdirSync(handoffDir);
  writeFileSync(join(handoffDir, "I-1.patch"), "diff\n");
  const connector = new FakeConnector();
  const started = await connector.start();
  t.after(() => connector.stop());
  const workers = new Workers({ ...base, isolation: "docker", stateDir: state, handoffDir, runsDir: join(state, "runs") }, () => {});
  Object.assign(workers.agent, { url: started.url, token: started.token, child: { pid: 0, kill() {} }, connector });
  let release;
  const blocked = new Promise((done) => { release = done; });
  let entered;
  const startedReplace = new Promise((done) => { entered = done; });
  const order = [];
  const orig = connector.put.bind(connector);
  connector.put = async (name, dir, mode) => {
    order.push(mode);
    if (mode === "replace") {
      await orig(name, dir, mode);
      entered();
      await blocked;
      return;
    }
    return orig(name, dir, mode);
  };
  const first = workers.invoke("build", { prior_patch: "/handoff/I-1.patch" }, "run-a");
  await startedReplace;
  rmSync(join(handoffDir, "I-1.patch"));
  writeFileSync(join(handoffDir, "I-2.patch"), "new\n");
  const second = workers.invoke("review", { patch: "/handoff/I-2.patch" }, "run-b");
  await new Promise((done) => setImmediate(done));
  assert.equal(workers.inputHolds.get(workers.agent), 2);
  assert.deepEqual(order, ["replace"], "the overlay does not start while the replace is in flight");
  release();
  await first;
  await second;
  assert.deepEqual(order, ["replace", "overlay"]);
  assert.equal(readFileSync(join(connector.root, "handoff", "I-1.patch"), "utf8"), "diff\n");
  assert.equal(readFileSync(join(connector.root, "handoff", "I-2.patch"), "utf8"), "new\n");
});

test("settling a finished run removes its handoff files", async () => {
  const removed = [];
  const entry = { run_id: "run-1", def: "build", issue: "I-1", stage: "build" };
  const active = [entry];
  const factory = {
    workers: {
      byRun: () => ({ getRun: async () => ({ status: "failed", result_text: "no" }), connector: { facts: {} } }),
      releaseRun: (id) => { removed.push(id); return Promise.resolve(); },
    },
    store: {
      update(ref, recipe, options) { const target = updateInPlace((id) => this.getIssue?.(id), ref, recipe, options); this.saveIssue?.(target); return target; },
      draft(ref) { return typeof ref === "string" ? this.getIssue?.(ref) : ref; },
      state: { active },
      removeActive: (id) => { const at = active.findIndex((item) => item.run_id === id); if (at >= 0) active.splice(at, 1); },
      getIssue: () => null,
    },
    runs: {},
    log() {},
  };
  await settle(factory, entry);
  assert.deepEqual(active, []);
  assert.deepEqual(removed, ["run-1"]);
});

test("a local container with no name does not start; a named one puts through runDocker", async () => {
  const state = mkdtempSync(join(tmpdir(), "put-standin-"));
  const handoffDir = join(state, "handoff");
  mkdirSync(handoffDir);
  writeFileSync(join(handoffDir, "I-1.patch"), "diff\n");
  const calls = [];
  const workers = new Workers({ ...base, workerHost: "", isolation: "docker", stateDir: state, handoffDir, runsDir: join(state, "runs") }, () => {});
  workers.runDocker = async (args, input) => {
    calls.push(args);
    if (input) for await (const chunk of input) chunk;
    return { ok: true, stdout: "", stderr: "" };
  };
  let n = 0;
  workers.agent.invoke = async () => ({ run_id: `run-${++n}` });
  await assert.rejects(() => workers.invoke("build", { prior_patch: "/handoff/I-1.patch" }, "k1"), /no container/);
  assert.deepEqual(calls, [], "no container: the run does not start");
  workers.agent.container = "jaiph-factory-aa";
  const named = await workers.invoke("build", { prior_patch: "/handoff/I-1.patch" }, "k2");
  assert.equal(named.run_id, "run-1");
  const tar = calls.find((args) => args.includes("tar"));
  assert.equal(tar[tar.indexOf("-u") + 1], "0");
  assert.equal(tar[tar.indexOf("-C") + 1], "/inputs/handoff");
  rmSync(state, { recursive: true, force: true });
});

test("a run that fails to start removes the handoff files", async (t) => {
  const state = mkdtempSync(join(tmpdir(), "handoff-fail-"));
  const handoffDir = join(state, "handoff");
  mkdirSync(handoffDir);
  const connector = new FakeConnector();
  const started = await connector.start();
  t.after(() => connector.stop());
  const workers = new Workers({ ...base, isolation: "docker", stateDir: state, handoffDir, runsDir: join(state, "runs") }, () => {});
  Object.assign(workers.agent, { url: started.url, token: started.token, child: { pid: 0, kill() {} }, invoke: async () => { throw new Error("worker refused"); } });
  workers.agent.connector = connector;
  await assert.rejects(() => workers.invoke("build", { prior_patch: "/handoff/I-1.patch" }, "k"), /worker refused/);
  assert.deepEqual(connector.puts.map((put) => put.name), ["handoff"]);
  assert.deepEqual(connector.removes, ["handoff"]);
});
