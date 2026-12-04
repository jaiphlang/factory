// A local Docker agent container keeps its own runs (keepsRuns):
// its jaiph writes to a tmpfs at /jaiph-runs, the factory's runs directory
// is read-only at /runs, and the factory copies each run through the
// worker's API into that directory (workspace/remote-runs.mjs), where the
// archive, spend and audits read it as before. FACTORY_WORKER_RUNS=mount
// keeps the old shared directory.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { PRIVATE_RUNS } from "../server/workers/commands.mjs";
import { Factory } from "../server/factory/index.mjs";
import { Store } from "../server/ledger/index.mjs";
import { Worker, Workers, keepsRuns, runsViaApi } from "../server/workers/index.mjs";
import { RemoteRuns } from "../server/workspace/index.mjs";

const config = (overrides = {}) => ({
  isolation: "docker",
  workerRuns: "api",
  workerImage: "jaiph-factory/worker:latest",
  workerMemory: "",
  env: { PATH: "/bin" },
  children: [],
  home: "/factory",
  contractFile: "/factory/contract.json",
  stateDir: "/state",
  cloneDir: "/state/clone",
  handoffDir: "/state/handoff",
  scratchDir: "/state/scratch",
  runsDir: "/state/runs",
  contextDir: "/state/context",
  archiveDir: "/state/archive",
  flowsRel: ".jaiph/factory/flows",
  maxConcurrent: 2,
  usageCommand: "",
  cursorCommand: "",
  githubApi: "",
  chaosCommand: "",
  jaiph: ["jaiph"],
  demo: false,
  ...overrides,
});

const flagged = (args, flag) => args.filter((_, index) => args[index - 1] === flag);

test("a local Docker agent keeps its runs in a tmpfs and is given no runs directory at all", async () => {
  const worker = new Worker(config(), "agent");
  assert.equal(keepsRuns(worker), true);
  assert.equal(runsViaApi(worker), true);
  const { args } = await worker.dockerCommand();
  assert.deepEqual(flagged(args, "--tmpfs").filter((arg) => arg.startsWith(PRIVATE_RUNS)), [`${PRIVATE_RUNS}:mode=1777,size=4g`]);
  assert.ok(flagged(args, "-e").includes(`JAIPH_RUNS_DIR=${PRIVATE_RUNS}`));
  const volumes = flagged(args, "-v");
  assert.equal(volumes.some((volume) => volume.startsWith("/state/runs:")), false, "the runs directory is not mounted, not even read-only");
  assert.deepEqual(volumes, [], "nothing is bind-mounted");
});

test("FACTORY_WORKER_RUNS=mount shares the runs directory as before", async () => {
  const worker = new Worker(config({ workerRuns: "mount" }), "agent");
  assert.equal(keepsRuns(worker), false);
  assert.equal(runsViaApi(worker), false);
  const { args } = await worker.dockerCommand();
  assert.ok(flagged(args, "-v").includes("/state/runs:/runs"));
  assert.equal(args.some((arg) => arg.startsWith(PRIVATE_RUNS)), false);
});

test("only a local Docker agent keeps private runs", () => {
  assert.equal(keepsRuns(new Worker(config(), "host")), false, "the host worker writes the runs directory itself");
  assert.equal(keepsRuns(new Worker(config({ isolation: "host" }), "all")), false, "host isolation has no container");
  assert.equal(keepsRuns(new Worker(config({ workerRuns: undefined }), "agent")), false, "only an explicit api setting");
});

const RUN_ID = "7c1d2e3f-0000-4000-8000-000000000002";
const DATE = "2026-12-02";
const NAME = "10-00-00-factory.jh";
const PATCH = "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-one\n+two\n";

// A stand-in jaiph serve: one finished run, its journal and one artifact.
// `deleted` records DELETE calls; `deleteStatus` is what it answers (405 is
// a jaiph older than 0.16.4, which has no such route).
function fakeServe(token, { deleted = [], deleteStatus = 204 } = {}) {
  const journal = [
    { type: "RUN_START", ts: "2026-12-02T10:00:00.000Z", run_id: RUN_ID },
    { type: "RUN_END", ts: "2026-12-02T10:00:05.000Z", run_id: RUN_ID, status: "succeeded" },
  ].map((line) => JSON.stringify(line)).join("\n") + "\n";
  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) return res.writeHead(401).end();
    if (req.method === "DELETE") {
      deleted.push(req.url);
      return res.writeHead(deleteStatus).end();
    }
    if (req.url === `/runs/${RUN_ID}/events`) return res.writeHead(200, { "content-type": "application/x-ndjson" }).end(journal);
    if (req.url === `/runs/${RUN_ID}/artifacts`) return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ artifacts: [{ path: "changes.patch", size: PATCH.length }] }));
    if (req.url === `/runs/${RUN_ID}/artifacts/changes.patch`) return res.writeHead(200).end(PATCH);
    res.writeHead(404).end();
  });
  return new Promise((done) => server.listen(0, "127.0.0.1", () => done(server)));
}

test("a finished run of a local container is copied into the runs directory through the API", async (t) => {
  const state = mkdtempSync(join(tmpdir(), "private-runs-"));
  const runsDir = join(state, "runs");
  // A host worker's run already in the runs directory, and an old one that
  // the archive, not the copy's pruning, deals with.
  mkdirSync(join(runsDir, DATE, "09-00-00-sync.jh"), { recursive: true });
  writeFileSync(join(runsDir, DATE, "09-00-00-sync.jh", "run_summary.jsonl"), "");
  mkdirSync(join(runsDir, "2026-01-01", "08-00-00-land.jh"), { recursive: true });

  const worker = new Worker(config({ stateDir: state, runsDir }), "agent");
  worker.token = "t0ken";
  const server = await fakeServe(worker.token);
  t.after(() => server.close());
  worker.url = `http://127.0.0.1:${server.address().port}`;

  const runs = new RemoteRuns(runsDir, null, { cacheDir: runsDir, workers: { byRun: () => worker }, viaApi: runsViaApi, log: () => {} });
  assert.ok(existsSync(join(runsDir, "2026-01-01")), "copies in the runs directory are never pruned as a cache");

  const entry = { run_id: RUN_ID, role: "agent" };
  const run = { run_id: RUN_ID, status: "succeeded", run_dir: `${PRIVATE_RUNS}/${DATE}/${NAME}` };
  assert.equal(await runs.pull(entry, run), true);

  // The folder carries the run id, so no other run shares it.
  const OWN = `${NAME}-7c1d2e3f`;
  const dir = join(runsDir, DATE, OWN);
  assert.match(readFileSync(join(dir, "run_summary.jsonl"), "utf8"), /RUN_END/);
  assert.equal(readFileSync(join(dir, "artifacts", "changes.patch"), "utf8"), PATCH);
  assert.equal(runs.resolve(`${DATE}~${OWN}`), dir);
  assert.equal(entry.key, `${DATE}~${OWN}`, "settle reads the run's own folder");
  const keys = runs.keys();
  assert.equal(keys.filter((key) => key === `${DATE}~${OWN}`).length, 1, "listed once");
  assert.ok(keys.includes(`${DATE}~09-00-00-sync.jh`), "the host worker's runs are still listed");
});

test("a worker that shares the runs directory is not pulled", async () => {
  const worker = new Worker(config({ workerRuns: "mount" }), "agent");
  const runs = new RemoteRuns("/state/runs", null, { cacheDir: "/state/runs", workers: { byRun: () => worker }, viaApi: runsViaApi, log: () => {} });
  assert.equal(await runs.pull({ run_id: RUN_ID }, { run_id: RUN_ID, status: "succeeded", run_dir: `/runs/${DATE}/${NAME}` }), false);
});

async function serving(t, options) {
  const worker = new Worker(config(), "agent");
  worker.token = "t0ken";
  const server = await fakeServe(worker.token, options);
  t.after(() => server.close());
  worker.url = `http://127.0.0.1:${server.address().port}`;
  return worker;
}

test("a settled run is deleted from the container that kept it", async (t) => {
  const deleted = [];
  const worker = await serving(t, { deleted });
  const lines = [];
  const dir = join(mkdtempSync(join(tmpdir(), "private-release-")), "runs");
  const runs = new RemoteRuns(dir, null, { cacheDir: dir, workers: { byRun: () => worker }, viaApi: runsViaApi, deletes: keepsRuns, log: (line) => lines.push(line) });
  assert.equal(await runs.pull({ run_id: RUN_ID }, { run_id: RUN_ID, status: "succeeded", run_dir: `${PRIVATE_RUNS}/${DATE}/${NAME}` }), true);
  assert.equal(await runs.release(worker, { run_id: RUN_ID, status: "succeeded" }), true);
  assert.deepEqual(deleted, [`/runs/${RUN_ID}`]);
  assert.deepEqual(lines, []);
});

test("a jaiph without DELETE /runs is tolerated quietly", async (t) => {
  for (const deleteStatus of [404, 405]) {
    const worker = await serving(t, { deleteStatus });
    const lines = [];
    const dir = join(mkdtempSync(join(tmpdir(), "private-release-")), "runs");
    const runs = new RemoteRuns(dir, null, { cacheDir: dir, workers: { byRun: () => worker }, viaApi: runsViaApi, deletes: keepsRuns, log: (line) => lines.push(line) });
    await runs.pull({ run_id: RUN_ID }, { run_id: RUN_ID, status: "succeeded", run_dir: `${PRIVATE_RUNS}/${DATE}/${NAME}` });
    assert.equal(await runs.release(worker, { run_id: RUN_ID, status: "succeeded" }), false);
    assert.deepEqual(lines, [], `nothing logged for ${deleteStatus}`);
  }
  // No answer at all: no throw either.
  const gone = new Worker(config(), "agent");
  gone.url = "http://127.0.0.1:9";
  const runs = new RemoteRuns("/state/runs", null, { cacheDir: "/state/runs", workers: { byRun: () => gone }, viaApi: runsViaApi, deletes: keepsRuns });
  assert.equal(await runs.release(gone, { run_id: RUN_ID }), false);
});

test("runs of a worker that does not keep them are never deleted", async (t) => {
  const deleted = [];
  const worker = await serving(t, { deleted });
  worker.config = config({ workerRuns: "mount" });
  const runs = new RemoteRuns("/state/runs", null, { cacheDir: "/state/runs", workers: { byRun: () => worker }, viaApi: runsViaApi, deletes: keepsRuns });
  assert.equal(await runs.release(worker, { run_id: RUN_ID }), false);
  // A remote worker's runs stay on its host: deletes is not given there.
  const remote = new RemoteRuns("/state/runs", null, { cacheDir: "/state/remote-runs", workers: { byRun: () => worker }, viaApi: runsViaApi });
  assert.equal(await remote.release(worker, { run_id: RUN_ID }), false);
  assert.deepEqual(deleted, []);
});

// Deleting before the run leaves the active list would make the next tick's
// getRun answer 404, and a finished run would settle as interrupted.
test("settle deletes a run only after it has left the active list", async (t) => {
  const state = mkdtempSync(join(tmpdir(), "private-settle-"));
  const cfg = config({ stateDir: state, cloneDir: join(state, "clone"), handoffDir: join(state, "handoff"), flowsRel: "flows", env: {}, check: "true", schedules: [], maxConcurrent: 4, policy: { usage_gate: false, max_runs_per_day: 100, max_parallel_builds: 1 } });
  const status = new Map([["run-done", "succeeded"], ["run-going", "running"]]);
  t.mock.method(Worker.prototype, "invoke", async () => ({ run_id: "run-new" }));
  t.mock.method(Worker.prototype, "getRun", async (id) => ({ run_id: id, status: status.get(id) ?? "running", result_text: JSON.stringify({ ok: true }) }));
  const workers = new Workers(cfg);
  Object.assign(workers.host, { url: "http://127.0.0.1:9", child: {} });
  Object.assign(workers.agent, { url: "http://127.0.0.1:9", child: {} });
  const store = new Store(join(state, "ledger"));
  store.state.active = [];
  await store.addActive({ run_id: "run-done", def: "selfcheck", role: "agent", by: "startup" });
  await store.addActive({ run_id: "run-going", def: "selfcheck", role: "agent", by: "startup" });
  const released = [];
  const runs = {
    keyForRunId: () => null,
    keeps: () => true,
    pull: async () => true,
    release: async (worker, run) => released.push([run.run_id, store.state.active.some((entry) => entry.run_id === run.run_id)]),
  };
  const repo = { head: () => "a".repeat(40), needsSync: () => false, upstreamHead: () => "a".repeat(40), branch: "main", githubProject: () => "" };
  const factory = new Factory({ config: cfg, store, workers, runs, repo, log: () => {} });
  await factory.tick();
  assert.deepEqual(released, [["run-done", false]], "the finished run, once it is no longer active; never the one still running");
});

// jaiph reports run_dir only once a run has ended. A run in flight is still
// copied, into the directory its RUN_START names (date, start time, source),
// so it shows on the Runs page and the watchdog sees its output.
test("a run in flight is copied though its worker has not reported its directory yet", async (t) => {
  const id = "9e8d7c6b-0000-4000-8000-000000000003";
  const journal = [
    { type: "RUN_START", def: "sync", source: "factory.jh", ts: "2026-12-03T08:12:40Z", run_id: id },
    { type: "STEP_START", ts: "2026-12-03T08:12:41Z", run_id: id },
  ].map((line) => JSON.stringify(line)).join("\n") + "\n";
  const server = createServer((req, res) => {
    if (req.url === `/runs/${id}/events`) return res.writeHead(200).end(journal);
    res.writeHead(404).end();
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const worker = new Worker(config(), "agent");
  worker.url = `http://127.0.0.1:${server.address().port}`;
  const runsDir = join(mkdtempSync(join(tmpdir(), "private-flight-")), "runs");
  const runs = new RemoteRuns(runsDir, null, { cacheDir: runsDir, workers: { byRun: () => worker }, viaApi: runsViaApi, log: () => {} });

  assert.equal(await runs.pull({ run_id: id }, { run_id: id, status: "running", run_dir: null }), true);
  const dir = join(runsDir, "2026-12-03", "08-12-40-factory.jh-9e8d7c6b");
  assert.match(readFileSync(join(dir, "run_summary.jsonl"), "utf8"), /STEP_START/);
  assert.ok(existsSync(join(dir, "heartbeat")), "a run in flight has a heartbeat");
  assert.deepEqual(runs.keys(), ["2026-12-03~08-12-40-factory.jh-9e8d7c6b"], "listed while it runs");
});

test("a journal with no usable start gives no directory", () => {
  const runs = new RemoteRuns("/state/runs", null, { cacheDir: "/state/runs" });
  assert.equal(runs.keyFromJournal("", "x"), null);
  assert.equal(runs.keyFromJournal(`${JSON.stringify({ type: "RUN_START", run_id: "x", ts: "soon", source: "factory.jh" })}\n`, "x"), null);
  assert.equal(runs.keyFromJournal(`${JSON.stringify({ type: "RUN_START", run_id: "other", ts: "2026-12-03T08:12:40Z", source: "factory.jh" })}\n`, "x"), null, "another run's start is not this run's");
});

// A stand-in whose artifact listing and artifact are set by the test.
// `listing`: [status, body]; `served`: what the artifact's body is.
async function limping(t, { listing, served = PATCH }) {
  const deleted = [];
  const journal = `${JSON.stringify({ type: "RUN_START", ts: "2026-12-02T10:00:00.000Z", run_id: RUN_ID })}\n`;
  const server = createServer((req, res) => {
    if (req.method === "DELETE") {
      deleted.push(req.url);
      return res.writeHead(204).end();
    }
    if (req.url === `/runs/${RUN_ID}/events`) return res.writeHead(200).end(journal);
    if (req.url === `/runs/${RUN_ID}/artifacts`) return res.writeHead(listing[0], { "content-type": "application/json" }).end(listing[1] ?? "");
    if (req.url === `/runs/${RUN_ID}/artifacts/changes.patch`) return res.writeHead(200).end(served);
    res.writeHead(404).end();
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const worker = new Worker(config(), "agent");
  worker.url = `http://127.0.0.1:${server.address().port}`;
  const dir = join(mkdtempSync(join(tmpdir(), "private-limp-")), "runs");
  const lines = [];
  const runs = new RemoteRuns(dir, null, { cacheDir: dir, workers: { byRun: () => worker }, viaApi: runsViaApi, deletes: keepsRuns, log: (line) => lines.push(line) });
  const run = { run_id: RUN_ID, status: "succeeded", run_dir: `${PRIVATE_RUNS}/${DATE}/${NAME}` };
  return { worker, runs, run, deleted, lines, dir };
}
const listed = (size) => [200, JSON.stringify({ artifacts: [{ path: "changes.patch", size }] })];

test("an artifact that arrives shorter than listed is not a complete copy, and is never deleted from its worker", async (t) => {
  const { worker, runs, run, deleted } = await limping(t, { listing: listed(PATCH.length), served: PATCH.slice(0, 20) });
  assert.equal(await runs.pull({ run_id: RUN_ID }, run), false);
  assert.equal(await runs.release(worker, run), false);
  assert.deepEqual(deleted, [], "the run stays on its worker");
});

test("a listing the worker does not know (404) is not complete, an empty one (200) is", async (t) => {
  const unknown = await limping(t, { listing: [404] });
  assert.equal(await unknown.runs.pull({ run_id: RUN_ID }, unknown.run), false);
  assert.equal(await unknown.runs.release(unknown.worker, unknown.run), false);
  assert.deepEqual(unknown.deleted, []);
  const none = await limping(t, { listing: [200, JSON.stringify({ artifacts: [] })] });
  assert.equal(await none.runs.pull({ run_id: RUN_ID }, none.run), true);
  assert.equal(await none.runs.release(none.worker, none.run), true);
});

test("a run not pulled in this process is not deleted", async (t) => {
  const { worker, runs, run, deleted, lines } = await limping(t, { listing: listed(PATCH.length) });
  assert.equal(await runs.release(worker, run), false);
  assert.deepEqual(deleted, []);
  assert.match(lines.join("\n"), /not verified complete/);
  assert.equal(await runs.pull({ run_id: RUN_ID }, run), true);
  assert.equal(await runs.release(worker, run), true);
});

// settle: an incomplete copy of a finished run is pulled again next tick.
test("settle leaves a run with an incomplete copy active, and settles it after several tries", async () => {
  const { settle } = await import("../server/factory/settle.mjs");
  const entry = { run_id: "r1", def: "selfcheck", role: "agent" };
  const active = [entry];
  const worker = { label: "worker", remote: false, getRun: async (id) => ({ run_id: id, status: "succeeded", result_text: "{}" }) };
  let pulls = 0;
  const factory = {
    workers: { byRun: () => worker },
    runs: { keys: () => [], keeps: () => true, pull: async () => (pulls += 1, false), release: async () => false },
    store: { removeActive: (id) => active.splice(active.findIndex((item) => item.run_id === id), 1), state: { active, env: null }, saveState() {} },
    log() {},
    parseResult: () => ({}),
  };
  for (let tick = 1; tick <= 4; tick++) {
    await settle(factory, entry);
    assert.equal(active.length, 1, `still active after try ${tick}`);
  }
  await settle(factory, entry);
  assert.equal(active.length, 0, "settled once it stayed incomplete");
  assert.equal(pulls, 5);
});

test("a missing patch says where it looked", async () => {
  const { takePatch } = await import("../server/factory/settle.mjs");
  const make = (key, resolved) => ({ runs: { keyForRunId: () => key, resolve: () => resolved, artifactFile: () => null } });
  const run = { run_id: "r1" };
  await assert.rejects(async () => takePatch(make(null, null), {}, run, {}, "built"), /No run directory was found for run r1/);
  await assert.rejects(async () => takePatch(make("k", null), {}, run, {}, "built"), /Looked in run directory k, which does not exist/);
  const dir = mkdtempSync(join(tmpdir(), "no-artifacts-"));
  await assert.rejects(async () => takePatch(make("k", dir), {}, run, {}, "built"), /run directory k, which exists; its artifacts folder does not exist/);
  mkdirSync(join(dir, "artifacts"));
  await assert.rejects(async () => takePatch(make("k", dir), {}, run, {}, "built"), /artifacts folder exists but has no changes.patch/);
});

// Two container runs and a host worker's run all start in the same second.
const ID_A = "aaaaaaaa-0000-4000-8000-00000000000a";
const ID_B = "bbbbbbbb-0000-4000-8000-00000000000b";
const START = "2026-12-04T10:00:00.000Z";

async function sameSecond(t, ids) {
  const hosted = Object.fromEntries(ids.map((id) => [id, {
    journal: [
      { type: "RUN_START", def: "build", source: "factory.jh", ts: START, run_id: id },
      { type: "RUN_END", ts: START, run_id: id, status: "succeeded" },
    ].map((line) => JSON.stringify(line)).join("\n") + "\n",
    patch: `patch of ${id}\n`,
  }]));
  const deleted = [];
  const server = createServer((req, res) => {
    if (req.method === "DELETE") return deleted.push(req.url), res.writeHead(204).end();
    const [, , id, what, file] = req.url.split("/");
    const run = hosted[id];
    if (!run) return res.writeHead(404).end();
    if (what === "events") return res.writeHead(200).end(run.journal);
    if (what === "artifacts" && !file) return res.writeHead(200).end(JSON.stringify({ artifacts: [{ path: "changes.patch", size: run.patch.length }] }));
    if (file === "changes.patch") return res.writeHead(200).end(run.patch);
    res.writeHead(404).end();
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const worker = new Worker(config(), "agent");
  worker.url = `http://127.0.0.1:${server.address().port}`;
  const runsDir = join(mkdtempSync(join(tmpdir(), "private-same-")), "runs");
  const lines = [];
  const runs = new RemoteRuns(runsDir, null, { cacheDir: runsDir, workers: { byRun: () => worker }, viaApi: runsViaApi, deletes: keepsRuns, log: (line) => lines.push(line) });
  return { worker, runs, runsDir, hosted, lines, deleted };
}
const inFlight = (id) => ({ run_id: id, status: "running", run_dir: null });
const done = (id) => ({ run_id: id, status: "succeeded", run_dir: `${PRIVATE_RUNS}/2026-12-04/10-00-00-factory.jh` });

test("two container runs of the same second end in two folders, each with its own journal and patch", async (t) => {
  const { runs, runsDir } = await sameSecond(t, [ID_A, ID_B]);
  const entries = [{ run_id: ID_A }, { run_id: ID_B }];
  for (const id of [ID_A, ID_B]) await runs.pull({ run_id: id }, inFlight(id));
  assert.deepEqual(readdirSync(join(runsDir, "2026-12-04")).sort(), ["10-00-00-factory.jh-aaaaaaaa", "10-00-00-factory.jh-bbbbbbbb"], "in flight");
  for (const [at, id] of [ID_A, ID_B].entries()) assert.equal(await runs.pull(entries[at], done(id)), true);
  assert.deepEqual(readdirSync(join(runsDir, "2026-12-04")).sort(), ["10-00-00-factory.jh-aaaaaaaa", "10-00-00-factory.jh-bbbbbbbb"], "finished: the same two folders");
  for (const [short, id] of [["aaaaaaaa", ID_A], ["bbbbbbbb", ID_B]]) {
    const dir = join(runsDir, "2026-12-04", `10-00-00-factory.jh-${short}`);
    assert.match(readFileSync(join(dir, "run_summary.jsonl"), "utf8"), new RegExp(id));
    assert.equal(readFileSync(join(dir, "artifacts", "changes.patch"), "utf8"), `patch of ${id}\n`);
  }
  assert.equal(entries[0].key, "2026-12-04~10-00-00-factory.jh-aaaaaaaa");
});

test("a container run does not touch the folder of a host worker's run of the same second", async (t) => {
  const { runs, runsDir } = await sameSecond(t, [ID_A]);
  const host = join(runsDir, "2026-12-04", "10-00-00-factory.jh");
  mkdirSync(host, { recursive: true });
  const hostJournal = `${JSON.stringify({ type: "RUN_START", run_id: "host-run", ts: START })}\n`;
  writeFileSync(join(host, "run_summary.jsonl"), hostJournal);
  assert.equal(await runs.pull({ run_id: ID_A }, inFlight(ID_A)), true);
  assert.equal(await runs.pull({ run_id: ID_A }, done(ID_A)), true);
  assert.deepEqual(readdirSync(host), ["run_summary.jsonl"], "nothing added");
  assert.equal(readFileSync(join(host, "run_summary.jsonl"), "utf8"), hostJournal);
  assert.match(readFileSync(join(runsDir, "2026-12-04", "10-00-00-factory.jh-aaaaaaaa", "run_summary.jsonl"), "utf8"), /RUN_END/);
});

test("a folder that holds another run is never written to, and its run is not released", async (t) => {
  const { worker, runs, runsDir, hosted, lines, deleted } = await sameSecond(t, [ID_A]);
  const dir = join(runsDir, "2026-12-04", "10-00-00-factory.jh-aaaaaaaa");
  mkdirSync(dir, { recursive: true });
  const other = `${JSON.stringify({ type: "RUN_START", run_id: ID_B, ts: START })}\n`;
  writeFileSync(join(dir, "run_summary.jsonl"), other);
  assert.equal(await runs.pull({ run_id: ID_A }, done(ID_A)), false);
  assert.equal(readFileSync(join(dir, "run_summary.jsonl"), "utf8"), other);
  assert.match(lines.join("\n"), /holds run/);
  // A verified copy whose folder is later taken over is not released either.
  rmSync(dir, { recursive: true });
  assert.equal(await runs.pull({ run_id: ID_A }, done(ID_A)), true);
  writeFileSync(join(dir, "run_summary.jsonl"), other);
  assert.equal(await runs.release(worker, done(ID_A)), false);
  assert.deepEqual(deleted, []);
  writeFileSync(join(dir, "run_summary.jsonl"), hosted[ID_A].journal);
  assert.equal(await runs.release(worker, done(ID_A)), true);
  assert.equal(deleted.length, 1);
});
