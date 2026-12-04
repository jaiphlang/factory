// A remote worker's runs and results: the mirror it reads, and the run's
// journal, output and patch read through the worker's API over the tunnel
// (a stand-in ssh and worker: fake-ssh.mjs). Dropped connections, a restart
// mid-run and an unreachable host included.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";

import { remoteLost, remoteUnreached } from "../server/factory/remote-lost.mjs";
import { settle, takePatch } from "../server/factory/settle.mjs";
import { cutOffByFactory } from "../server/factory/cancel.mjs";
import { cutOffByShutdown } from "../server/factory/shutdown.mjs";
import { COPY_SCRIPT, PRUNE_SCRIPT, rewriteDockerArgs, rewriteProcess } from "../server/workers/remote-home.mjs";
import { Workers } from "../server/workers/index.mjs";
import { RemoteRuns } from "../server/workspace/index.mjs";
import { fakeSsh, until } from "./fake-ssh.mjs";
import { tracedKill } from "./kill.mjs";
import { updateInPlace } from "../server/core/recipe.mjs";

const RUN_ID = "3f2a9c1e-0000-4000-8000-000000000001";
const DIR = "/runs/2026-11-27/10-00-00-factory.jh";
const KEY = "2026-11-27~10-00-00-factory.jh-3f2a9c1e";
const PATCH = "diff --git a/a.txt b/a.txt\nnew file mode 100644\nindex 0000000..e69de29\n--- /dev/null\n+++ b/a.txt\n@@ -0,0 +1 @@\n+hello\n";
const opened = [];
const sh = (cwd, ...argv) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...argv], { cwd, encoding: "utf8" }).trim();
const event = (type, extra = {}) => ({ type, ts: new Date().toISOString(), run_id: RUN_ID, ...extra });

function setup({ isolation = "docker" } = {}) {
  const fake = fakeSsh();
  const stateDir = mkdtempSync(join(tmpdir(), "remote-runs-"));
  const cloneDir = join(stateDir, "clone");
  mkdirSync(cloneDir);
  sh(cloneDir, "init", "-q");
  writeFileSync(join(cloneDir, "a.txt"), "one\n");
  sh(cloneDir, "add", ".");
  sh(cloneDir, "commit", "-q", "-m", "first");
  const configFile = join(stateDir, "factory.json");
  writeFileSync(configFile, JSON.stringify({ worker_host: "build@box" }));
  const config = {
    isolation, workerImage: "jaiph-factory/worker:latest", workerMemory: "", workerHost: "build@box", workerSsh: [], configFile,
    env: { PATH: process.env.PATH, HOME: stateDir }, children: [], home: "/factory", contractFile: "/factory/contract.json", stateDir, cloneDir,
    handoffDir: join(stateDir, "handoff"), scratchDir: join(stateDir, "scratch"), runsDir: join(stateDir, "runs"), contextDir: join(stateDir, "context"),
    archiveDir: join(stateDir, "archive"), flowsRel: "flows", maxConcurrent: 2, usageCommand: "", cursorCommand: "", githubApi: "", chaosCommand: "", jaiph: ["jaiph"], demo: false,
  };
  mkdirSync(config.handoffDir);
  const lines = [];
  const workers = new Workers(config, (line) => lines.push(line));
  const standIns = (agent) => {
    agent.programs = { ssh: fake.ssh, keyscan: fake.keyscan };
    agent.backoff = { first: 50, max: 200 };
    return agent;
  };
  standIns(workers.agent);
  const fresh = workers.newAgent.bind(workers);
  workers.newAgent = (...args) => standIns(fresh(...args));
  opened.push(workers);
  const runs = () => new RemoteRuns(config.runsDir, null, { cacheDir: join(stateDir, "remote-runs"), workers, log: (line) => lines.push(line) });
  return { fake, workers, agent: workers.agent, config, runs, lines, cloneDir, stateDir };
}

async function up(context) {
  await context.agent.start().catch(() => {});
  context.workers.trustHost(context.workers.remoteInfo().key.offered);
  await context.agent.start();
}

afterEach(async () => {
  for (const workers of opened.splice(0)) {
    for (const old of workers.retired) await old.stop();
    await workers.agent.stop();
  }
});

const entry = { run_id: RUN_ID, def: "build", issue: "I-1", stage: "build", started_at: new Date().toISOString() };
const running = (extra = {}) => ({ run_id: RUN_ID, run_dir: DIR, status: "running", ...extra });

test("each HEAD has its own mirror directory: one a run started on keeps its tree when HEAD moves", () => {
  const root = mkdtempSync(join(tmpdir(), "mirror-script-"));
  const mirror = (name) => join(root, "mirror", name);
  const pack = (files) => {
    const source = mkdtempSync(join(tmpdir(), "mirror-source-"));
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(join(source, name, ".."), { recursive: true });
      writeFileSync(join(source, name), text);
    }
    return execFileSync("tar", ["-cf", "-", "-C", source, "."]);
  };
  const copy = (name, tar, mode = "mirror") => execFileSync("sh", ["-c", COPY_SCRIPT, "copy", mirror(name), mode], { input: tar });
  const prune = (...keep) => execFileSync("sh", ["-c", PRUNE_SCRIPT, "prune", join(root, "mirror"), ...keep]);
  copy("old", pack({ "a.txt": "before\n", "gone.txt": "stale\n" }));
  // Read-only for the agent's user: a write into the mirror is refused.
  assert.equal(statSync(join(mirror("old"), "a.txt")).mode & 0o222, 0);
  const inode = statSync(mirror("old")).ino;
  // HEAD moved: the new tree goes to its own directory, the old one is not touched.
  copy("new", pack({ "a.txt": "after\n" }));
  assert.equal(readFileSync(join(mirror("old"), "a.txt"), "utf8"), "before\n", "the run on the old mirror still sees its tree");
  assert.equal(existsSync(join(mirror("old"), "gone.txt")), true);
  assert.equal(statSync(mirror("old")).ino, inode);
  assert.equal(readFileSync(join(mirror("new"), "a.txt"), "utf8"), "after\n");
  // A copy of a complete mirror leaves it as it is.
  copy("new", pack({ "a.txt": "again\n" }));
  assert.equal(readFileSync(join(mirror("new"), "a.txt"), "utf8"), "after\n");
  // Removed only once nothing names it.
  prune("old", "new");
  assert.equal(existsSync(mirror("old")), true);
  prune("new");
  assert.equal(existsSync(mirror("old")), false);
  assert.equal(existsSync(`${mirror("old")}.done`), false);
  assert.equal(readFileSync(join(mirror("new"), "a.txt"), "utf8"), "after\n");
  // The handoff files are added over what is there.
  execFileSync("sh", ["-c", COPY_SCRIPT, "copy", mirror("new"), "overlay"], { input: pack({ "extra.txt": "x\n" }) });
  assert.equal(readFileSync(join(mirror("new"), "a.txt"), "utf8"), "after\n");
  copy("new", pack({ "only.txt": "y\n" }), "replace");
  assert.equal(existsSync(join(mirror("new"), "a.txt")), false, "replace drops what was there");
  assert.equal(readFileSync(join(mirror("new"), "only.txt"), "utf8"), "y\n");
  assert.equal(statSync(join(mirror("new"), "only.txt")).mode & 0o222, 0, "a replaced copy is not writable");
});

test("the container gets the host's mirror, scratch and runs; agents get the mirror read-only", () => {
  const config = { cloneDir: "/s/clone", handoffDir: "/s/handoff", scratchDir: "/s/scratch", runsDir: "/s/runs" };
  const pairs = [["/s/clone", "/h/mirror"], ["/s/handoff", "/h/handoff"], ["/s/scratch", "/h/scratch"], ["/s/runs", "/h/runs"]];
  const args = ["run", "-v", `${config.cloneDir}:/repo:ro`, "-v", "/s/handoff:/handoff:ro", "-v", "/s/scratch:/scratch", "-v", "/s/runs:/runs", "-v", "/f/contract.json:/opt/contract.json:ro", "-e", "KEY", "image"];
  assert.deepEqual(rewriteDockerArgs(args, pairs), ["run", "-v", "/h/mirror:/repo:ro", "-v", "/h/handoff:/handoff:ro", "-v", "/h/scratch:/scratch", "-v", "/h/runs:/runs", "-v", "/f/contract.json:/opt/contract.json:ro", "-e", "KEY", "image"]);
  const process = rewriteProcess({ command: "jaiph", args: ["serve", "--workspace", "/s/clone", "--env", "FACTORY_SCRATCH=/s/scratch", "/s/clone/flows/factory.jh"], env: { JAIPH_RUNS_DIR: "/s/runs", OTHER: "x" } }, pairs);
  assert.deepEqual(process.args, ["serve", "--workspace", "/h/mirror", "--env", "FACTORY_SCRATCH=/h/scratch", "/h/mirror/flows/factory.jh"]);
  assert.deepEqual(process.env, { JAIPH_RUNS_DIR: "/h/runs", OTHER: "x" });
});

test("the worker starts on a mirror of HEAD; a landing or a sync starts new runs on a new one and keeps the old for a run on it", async () => {
  const context = setup();
  await up(context);
  const { fake, workers, agent, cloneDir } = context;
  const worker = () => fake.calls().filter((call) => call.worker).at(-1).argv.at(-1);
  const copies = () => fake.calls().filter((call) => call.copy && call.mode === "mirror");
  const head = () => sh(cloneDir, "rev-parse", "HEAD");
  const first = head();
  assert.match(worker(), new RegExp(`'${agent.base}/mirror/${first}:/repo:ro'`));
  assert.ok(!worker().includes(":/handoff"), "handoff is not a bind mount");
  assert.match(worker(), new RegExp(`'${agent.base}/scratch:/scratch'`));
  assert.match(worker(), new RegExp(`'${agent.base}/runs:/runs'`));
  assert.ok(!worker().includes(context.config.runsDir), "no path of this machine for the runs");
  assert.equal(copies().length, 1, "copied when the worker started");
  assert.equal(copies()[0].target, `${agent.base}/mirror/${first}`);
  const listing = execFileSync("tar", ["-tf", join(fake.dir, copies()[0].file)], { encoding: "utf8" });
  assert.match(listing, /a\.txt/);
  assert.match(listing, /\.git\//, "a git repository, so scratch clones can start from it");

  assert.equal(await workers.refreshMirror(), false, "nothing moved: nothing is copied");
  // A run is in flight on the first mirror.
  workers.agent.invoked.add(RUN_ID);
  const old = workers.agent;
  writeFileSync(join(cloneDir, "a.txt"), "two\n");
  sh(cloneDir, "commit", "-qam", "landed");
  const second = head();
  assert.equal(await workers.refreshMirror(), true, `a landing moved the clone: ${context.lines.slice(-3).join(" / ")}`);
  assert.equal(copies().length, 2);
  assert.equal(copies()[1].target, `${agent.base}/mirror/${second}`, "the new HEAD has its own directory");
  assert.notEqual(workers.agent, old, "new runs go to a worker on the new mirror");
  assert.match(worker(), new RegExp(`'${agent.base}/mirror/${second}:/repo:ro'`));
  assert.equal(old.mounted, `${agent.base}/mirror/${first}`, "the run in flight keeps the mirror it started on");
  assert.ok(workers.retired.includes(old));
  const prunes = () => fake.calls().filter((call) => call.prune);
  assert.deepEqual(prunes().at(-1).keep.sort(), [first, second].sort(), "the old mirror stays while a run uses it");

  // Its run settles: the old worker stops and the old mirror goes.
  await workers.retire([]);
  assert.equal(workers.retired.length, 0);
  assert.deepEqual(prunes().at(-1).keep, [second]);

  writeFileSync(join(cloneDir, "a.txt"), "three\n");
  sh(cloneDir, "commit", "-qam", "synced");
  const third = head();
  await workers.invoke("build", {}, "k").catch(() => {});
  assert.equal(copies().length, 3, "an agent never starts on a mirror older than the clone");
  assert.equal(copies()[2].target, `${workers.agent.base}/mirror/${third}`);
  assert.ok(fake.calls().some((call) => call.exec && call.remote.includes("'tar'") && call.remote.includes("'-u' '0'")), "the handoff files are put into the container as root");
});

test("a run in flight shows its newest journal, output and status on every pull", async () => {
  const context = setup();
  await up(context);
  const runs = context.runs();
  const hosted = { run: running(), events: [event("RUN_START", { def: "build", source: "factory.jh" }), event("STEP_START", { id: "s1", seq: 1, depth: 0 }), event("PROMPT_START", { step_id: "s1" })] };
  context.fake.set({ runs: { [RUN_ID]: hosted } });
  assert.equal(await runs.pull(entry, hosted.run), true);
  assert.equal(runs.keyForRunId(RUN_ID, { key: KEY }), KEY);
  assert.equal(runs.summarize(KEY).status, "running");
  const first = runs.journal(KEY);
  assert.equal(first.events.length, 3);
  assert.equal(runs.journal(KEY, first.stamp).events, null, "unchanged: nothing is read again");
  const printed = runs.output(KEY);

  // The prompt prints while it runs: no step has ended, the run's own output grows.
  hosted.run = running({ stdout: "x".repeat(500) });
  hosted.events.push(event("LOGWARN", { message: "heartbeat 30s" }));
  context.fake.set({ runs: { [RUN_ID]: hosted } });
  await runs.pull(entry, hosted.run);
  const second = runs.journal(KEY, first.stamp);
  assert.equal(second.events.length, 4, "the journal follows the run");
  assert.ok(runs.output(KEY).bytes >= printed.bytes + 500, "a prompt in progress counts as output");
  assert.ok(runs.output(KEY).at >= printed.at);
  assert.equal(runs.list().runs.find((run) => run.key === KEY).status, "running", "the runs page lists it");
  assert.equal(runs.detail(KEY).key, KEY);
});

test("a patch that appears after the last look is fetched when the run finishes", async () => {
  const context = setup();
  await up(context);
  const runs = context.runs();
  const hosted = { run: running(), events: [event("RUN_START", { def: "build", source: "factory.jh" }), event("STEP_START", { id: "s1", seq: 1, depth: 0 })] };
  context.fake.set({ runs: { [RUN_ID]: hosted } });
  await runs.pull(entry, hosted.run);
  assert.equal(runs.artifactFile(KEY, "changes.patch"), null);

  // It finishes between two looks.
  hosted.run = { run_id: RUN_ID, run_dir: DIR, status: "succeeded", result_text: "{}" };
  hosted.events.push(event("STEP_END", { id: "s1", seq: 1, depth: 0, status: 0, out_content: "done\n" }), event("RUN_END", { status: 0 }));
  hosted.artifacts = { "changes.patch": PATCH };
  context.fake.set({ runs: { [RUN_ID]: hosted } });
  await runs.pull(entry, hosted.run);
  assert.equal(runs.summarize(KEY).status, "succeeded");
  assert.equal(runs.stepOutput(KEY, 1, "out").text, "done\n");
  const found = runs.artifactFile(KEY, "changes.patch");
  assert.equal(found.size, PATCH.length);
  assert.equal(readFileSync(found.file, "utf8"), PATCH);

  // And it lands through the usual patch step.
  const saved = [];
  const issue = { id: "I-1", runs: [], state: "building" };
  const factory = { runs, authoredPatch: (_issue, text) => text, store: { savePatch: (id, text) => saved.push([id, text]) }, releaseDependents: async () => {} };
  await takePatch(factory, issue, { run_id: RUN_ID, key: KEY }, { base_sha: "abc" }, "build");
  assert.deepEqual(saved, [["I-1", PATCH]]);
  assert.equal(issue.patch.files, 1);
});

test("a dropped connection mid-run keeps the copy, and the run is read again by its id", async () => {
  const context = setup();
  await up(context);
  const { fake, agent } = context;
  const runs = context.runs();
  const hosted = { run: running(), events: [event("RUN_START", { def: "build", source: "factory.jh" })] };
  fake.set({ runs: { [RUN_ID]: hosted } });
  await runs.pull(entry, hosted.run);
  tracedKill("remote-runs dropped tunnel", fake.calls().filter((call) => call.tunnel).at(-1).pid, "SIGTERM");
  await until(async () => !(await agent.health()));
  await assert.rejects(runs.pull(entry, hosted.run), (error) => error.timeout === true, "no answer: the caller leaves the run alone");
  assert.equal(runs.journal(KEY).events.length, 1, "what was copied stays");
  hosted.events.push(event("STEP_START", { id: "s1", seq: 1, depth: 0 }));
  fake.set({ runs: { [RUN_ID]: hosted } });
  await until(async () => Boolean(await agent.health()));
  assert.equal(await agent.getRun(RUN_ID).then((run) => run.run_id), RUN_ID, "attached again by id");
  await runs.pull(entry, hosted.run);
  assert.equal(runs.journal(KEY).events.length, 2);
});

// A factory around the real settle step, with the pieces it calls stubbed.
function stub(context, runs) {
  const failed = [];
  const issue = { id: "I-1", runs: [{ run_id: RUN_ID }], state: "building", limit_retries: 0 };
  const active = [{ ...entry }];
  const factory = {
    workers: context.workers, runs, remoteMisses: new Map(), clock: { wall: () => Date.now() }, log: () => {}, failed, issue,
    store: {
      update(ref, recipe, options) { const target = updateInPlace((id) => this.getIssue?.(id), ref, recipe, options); this.saveIssue?.(target); return target; },
      draft(ref) { return typeof ref === "string" ? this.getIssue?.(ref) : ref; },
      state: { active },
      removeActive: (id) => { const at = active.findIndex((item) => item.run_id === id); if (at >= 0) active.splice(at, 1); },
      getIssue: () => issue,
      saveState: () => {},
    },
    needsAttention: (_issue, from, message, note) => failed.push({ from, message, note }),
    requeueInterrupted: () => failed.push({ requeued: true }),
    cutOffByShutdown: (status, text) => cutOffByShutdown(factory, status, text),
    cutOffByFactory: (entry) => cutOffByFactory(factory, entry),
    remoteLost: (item) => remoteLost(factory, item),
    remoteUnreached: (item) => remoteUnreached(factory, item),
  };
  return factory;
}

test("a restarted factory finds a finished remote run and settles it; one the worker lost is failed, not run again", async () => {
  const context = setup();
  await up(context);
  const hosted = { run: { run_id: RUN_ID, run_dir: DIR, status: "failed", result_text: "the build broke" }, events: [event("RUN_START", { def: "build", source: "factory.jh" }), event("STEP_END", { id: "s1", seq: 1, depth: 0, status: 1 }), event("RUN_END", { status: 1 })] };
  context.fake.set({ runs: { [RUN_ID]: hosted } });
  // A new process: new objects over the same state directory.
  const factory = stub(context, context.runs());
  factory.failIssue = (_issue, stage, message) => factory.failed.push({ stage, message });
  await settle(factory, factory.store.state.active[0]);
  assert.equal(factory.runs.summarize(KEY).status, "failed", "its journal was read from the worker");
  assert.equal(factory.failed.length, 1);
  assert.match(factory.failed[0].message, /the build broke/);

  // The worker does not know this one: it was running when the old process died.
  context.fake.set({ runs: {} });
  const lost = stub(context, context.runs());
  await settle(lost, lost.store.state.active[0]);
  assert.equal(lost.failed.some((item) => item.requeued), false, "never put back in line to run again here");
  assert.equal(lost.failed.length, 1);
  assert.match(lost.failed[0].message, /The agent worker on build@box no longer has this run.*not started again on this machine/);
  assert.equal(lost.store.state.active.length, 0);
});

test("a remote that cannot be reached leaves the run alone, then fails it with a plain reason", async () => {
  const context = setup();
  await up(context);
  context.fake.set({ runs: { [RUN_ID]: { run: running(), events: [event("RUN_START", { def: "build", source: "factory.jh" })] } } });
  const factory = stub(context, context.runs());
  factory.unreachableMs = 400;
  await context.workers.agent.stop();
  context.workers.agent.url = "http://127.0.0.1:1";
  context.workers.agent.child = { pid: 0, kill() {} };
  await settle(factory, factory.store.state.active[0]);
  assert.equal(factory.store.state.active.length, 1, "one miss: the run stays");
  assert.equal(factory.failed.length, 0);
  await new Promise((done) => setTimeout(done, 450));
  await settle(factory, factory.store.state.active[0]);
  assert.equal(factory.store.state.active.length, 0);
  assert.equal(factory.failed.length, 1);
  assert.match(factory.failed[0].message, /^The agent worker on build@box has not answered for \d+ minutes, so this run was marked failed\. It was not started again on this machine\./);
  assert.equal(factory.failed.some((item) => item.requeued), false);
});
