// The agent container runs the image this process resolved at start, never
// pulls one, and a missing image stops the start with a clear error.

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ledgerView, siblingMountArgs } from "./commands.mjs";
import { GRANTED } from "./grants.mjs";
import { REVIVE_MS, Worker, Workers } from "./index.mjs";

const config = (workerImage) => ({
  isolation: "docker",
  workerImage,
  workerMemory: "",
  env: { PATH: "/bin", FACTORY_SUPERVISED: "1", FACTORY_TOKEN: "secret" },
  children: [],
  context: [],
  home: "/factory",
  stateDir: "/state",
  cloneDir: "/state/clone",
  handoffDir: "/state/handoff",
  scratchDir: "/state/scratch",
  runsDir: "/runs",
  contextDir: "/state/context",
  archiveDir: "/state/archive",
  flowsRel: ".jaiph/factory/flows",
  maxConcurrent: 2,
  usageCommand: "",
  demo: false,
});

test("the agent container runs the resolved image and never pulls it", async () => {
  const { args, env } = await new Worker(config("registry.example/team/worker:7"), "agent").dockerCommand();
  // A local container waits for its seed, then runs the seeded entrypoint.
  assert.equal(args[args.indexOf("--entrypoint") + 1], "/bin/sh");
  assert.equal(args[args.indexOf("-c") - 1], "registry.example/team/worker:7");
  assert.match(args[args.indexOf("-c") + 1], /\/inputs\/\.ready[\s\S]*exec \/inputs\/factory\/docker\/worker-entrypoint\.sh/);
  assert.equal(args[args.indexOf("--pull") + 1], "never");
  assert.equal(env.FACTORY_SUPERVISED, undefined, "a worker is not supervised by our launcher");
  assert.equal(env.FACTORY_TOKEN, undefined);
  assert.ok(args.includes("FACTORY_ENTRY=/repo/.jaiph/factory/flows/factory.jh"));
  assert.ok(!args.some((arg) => arg.includes("/last-good")));
  // A local container mounts none of the factory's directories that are
  // inputs: the archive, the runs, the ledger and the related repositories
  // are seeded or handed off. /scratch is the container's own volume.
  const mounts = args.filter((arg, index) => args[index - 1] === "-v");
  // This config has no workerRuns, the FACTORY_WORKER_RUNS=mount fallback:
  // its runs directory is the one shared folder left.
  assert.deepEqual(mounts, ["/runs:/runs"], "nothing else is bind-mounted into a local container");
  for (const own of ["/repo", "/context", "/scratch"]) assert.ok(args.includes(`type=volume,dst=${own},volume-nocopy`), own);
  // The factory's own files and the clone are seeded (seed.mjs), never mounted.
  assert.ok(!mounts.some((mount) => mount.includes("/opt/factory") || mount.startsWith("/factory/")), "no factory file is mounted");
  assert.ok(!mounts.some((mount) => mount.includes("/repo")), "the clone is not mounted");
  assert.ok(args.includes("type=volume,dst=/repo,volume-nocopy"), "the clone is seeded into the container's own volume");
  assert.ok(!mounts.some((mount) => mount.includes("check-slots")), "check slots are gone");
  assert.ok(!mounts.some((mount) => mount.includes("/ledger") || mount.includes("state.json") || mount.endsWith(":/ledger:ro")), "no ledger, and state.json never");
  const sourceOf = (mount) => mount.slice(0, mount.indexOf(":"));
  assert.ok(mounts.every((mount) => sourceOf(mount) !== "/state" && !sourceOf(mount).endsWith("/local.json")), "the state directory and local.json stay unmounted");
  assert.ok(!args.some((arg) => arg.includes("local.json")), "local.json is not an argument");
  assert.equal(args[args.indexOf("--read-only")], "--read-only", "the rest of the container is read-only too");
  assert.ok(!mounts.some((mount) => mount.includes("/handoff") || mount.includes(config("worker:1").handoffDir)), "handoff is not a bind mount");
  assert.ok(args.includes("/inputs:exec,mode=755,size=1g"), "put files land on a root-writable tmpfs");
  assert.ok(args.includes("/handoff:mode=755,size=1g"), "workflows still read /handoff");

  // The last good workflows: seeded beside the clone, which stays the workspace.
  const fallback = (await new Worker(config("worker:1"), "agent").dockerCommand("/state/last-good/abc")).args;
  assert.ok(fallback.includes("type=volume,dst=/last-good,volume-nocopy"));
  assert.ok(fallback.includes("type=volume,dst=/repo,volume-nocopy"));
  assert.ok(!fallback.some((arg) => arg.includes("/state/last-good/abc") || arg.includes("/state/clone:")), "neither is mounted");
  assert.ok(fallback.includes("FACTORY_ENTRY=/last-good/.jaiph/factory/flows/factory.jh"));
});

test("a declared sibling snapshot is mounted read-only, and a bad path is not", async () => {
  const cfg = config("worker:1");
  cfg.siblingMounts = [
    { name: "sib", path: "/siblings/sib/landed" },
    { name: "bad", path: "/tmp/evil:rw" },
    { name: "../x", path: "/siblings/nope" },
  ];
  // A local container is seeded with the sibling's snapshot (seed.mjs),
  // never mounted; an ssh host's container still mounts it read-only.
  const { args } = await new Worker(cfg, "agent").dockerCommand();
  const mounts = args.filter((arg, index) => args[index - 1] === "-v");
  assert.deepEqual(mounts.filter((mount) => !mount.endsWith(":/runs")), [], "nothing but the fallback's runs directory is mounted into a local container");
  assert.equal(args.filter((arg) => arg === "--read-only").length, 1);
  const ssh = siblingMountArgs(cfg.siblingMounts).filter((arg, index, all) => all[index - 1] === "-v");
  assert.deepEqual(ssh, ["/siblings/sib/landed:/context/sib:ro"], "only the valid one, read-only, never a bad path");
});

test("the ledger view an ssh host's container mounts holds the audit's files and keeps admin tokens out; a local one mounts none", async () => {
  const state = mkdtempSync(join(tmpdir(), "factory-ledger-mount-"));
  const ledger = join(state, "ledger");
  const token = "child-admin-token-9f3c";
  mkdirSync(join(ledger, "issues"), { recursive: true });
  mkdirSync(join(ledger, "patches"), { recursive: true });
  writeFileSync(join(ledger, "history.csv"), "at,issue,from,to,by,note\n");
  writeFileSync(join(ledger, "runs.csv"), "at,issue,run_id,def,status\n");
  writeFileSync(join(ledger, "dispatch.csv"), "at,kind\n");
  writeFileSync(join(ledger, "issues", "I-0001.md"), "---\nid: \"I-0001\"\n---\n");
  writeFileSync(join(ledger, "state.json"), `${JSON.stringify({ children: [{ id: "web", token }] })}\n`);
  writeFileSync(join(ledger, "patches", "I-0001.patch"), "secret patch\n");

  // A local container mounts no part of the ledger: the audit gets its digest
  // in the handoff files (factory/improvement-digest.mjs handOffAuditDigest).
  const { args: local } = await new Worker({ ...config("worker:1"), stateDir: state }, "agent").dockerCommand();
  assert.equal(local.includes(token), false, "the admin token is not on the docker command line");
  assert.ok(!local.some((arg) => arg.includes(ledger)), "no ledger path is mounted into a local container");

  // The view a container on an ssh host still mounts.
  const mountsOf = async () => {
    const view = ledgerView(state);
    const mounts = view.filter((arg, index) => view[index - 1] === "-v");
    assert.ok(!mounts.some((mount) => mount.includes("state.json") || mount.includes("/patches") || mount.includes("dispatch.csv") || mount.endsWith(":/ledger:ro") || mount.endsWith(`${ledger}:/ledger:ro`)));
    return mounts.filter((mount) => mount.includes("/ledger"));
  };

  assert.deepEqual((await mountsOf()).sort(), [
    `${ledger}/history.csv:/ledger/history.csv:ro`,
    `${ledger}/issues:/ledger/issues:ro`,
    `${ledger}/runs.csv:/ledger/runs.csv:ro`,
  ].sort());

  rmSync(join(ledger, "runs.csv"));
  assert.deepEqual((await mountsOf()).sort(), [
    `${ledger}/history.csv:/ledger/history.csv:ro`,
    `${ledger}/issues:/ledger/issues:ro`,
  ].sort());

  // A symlink must not be followed onto state.json or the ledger root.
  rmSync(join(ledger, "history.csv"));
  symlinkSync("state.json", join(ledger, "history.csv"));
  rmSync(join(ledger, "issues"), { recursive: true });
  symlinkSync(ledger, join(ledger, "issues"));
  assert.deepEqual(await mountsOf(), []);
});

test("a missing worker image leaves the agent down with the reason, and the factory going", async (t) => {
  const started = [];
  t.mock.method(Worker.prototype, "start", async function () { started.push(this.role); });
  const workers = new Workers(config("jaiph-factory-test/missing:never-built"));
  workers.runDocker = async () => ({ ok: true, stdout: "", stderr: "" });
  await workers.start();
  assert.deepEqual(started, ["host"], "the host worker starts; the agent container is never run");
  assert.match(workers.agent.error, /The worker image jaiph-factory-test\/missing:never-built is not on this machine: build or pull it/);
  assert.deepEqual(workers.problems().map((problem) => [problem.role, problem.kind]), [["agent", "down"]]);
  assert.equal(workers.down.length, 1);
  assert.equal(await workers.revive(Date.now()), false, "not tried again within a minute");
});

describe("agent container refresh", { concurrency: false }, () => {

test("changed workflows get a fresh agent container while runs in flight finish on the old one", async (t) => {
  const started = [];
  const stopped = [];
  t.mock.method(Worker.prototype, "start", async function () { started.push(this); });
  t.mock.method(Worker.prototype, "stop", async function () { stopped.push(this); });
  t.mock.method(Worker.prototype, "restart", async function () { throw new Error("must not drain"); });
  const workers = new Workers(config("worker:1"));
  const old = workers.agent;

  await workers.refreshAgent(["run-a"]);
  assert.notEqual(workers.agent, old);
  assert.deepEqual(started, [workers.agent]);
  assert.equal(workers.byRun({ role: "agent", run_id: "run-a" }), old, "the run in flight stays where it started");
  assert.equal(workers.byRun({ role: "agent", run_id: "run-b" }), workers.agent, "new runs go to the fresh container");
  assert.equal(workers.for("build"), workers.agent);
  assert.equal(workers.byRun({ role: "host", run_id: "run-a" }), workers.host);

  await workers.retire([{ run_id: "run-a" }]);
  assert.deepEqual(stopped, [], "the old container stays while its run is active");
  await workers.retire([]);
  assert.deepEqual(stopped, [old]);
  assert.equal(workers.byRun({ role: "agent", run_id: "run-a" }), workers.agent);
});

test("a second workflow refresh records only the runs the container is serving", async (t) => {
  const stopped = [];
  t.mock.method(Worker.prototype, "start", async function () {});
  t.mock.method(Worker.prototype, "stop", async function () { stopped.push(this); });
  t.mock.method(Worker.prototype, "restart", async function () { throw new Error("must not drain"); });
  const workers = new Workers(config("worker:1"));
  const older = workers.agent;
  await workers.refreshAgent(["run-a"]);
  const idle = workers.agent;
  await workers.refreshAgent(["run-a"]);
  assert.equal(workers.byRun({ role: "agent", run_id: "run-a" }), older);
  assert.equal(idle.runs.has("run-a"), false, "a refresh records only the runs this container is serving");
  const fresh = workers.agent;
  await workers.retire([{ run_id: "run-a" }]);
  assert.deepEqual(stopped, [idle]);
  assert.deepEqual(workers.retired, [older]);
  assert.equal(workers.agent, fresh);
});

});

test("keys newer workflows declare are granted empty, so the worker still starts", async () => {
  const clone = mkdtempSync(join(tmpdir(), "factory-grants-"));
  mkdirSync(join(clone, "flows", "lib"), { recursive: true });
  writeFileSync(join(clone, "flows", "chaos.jh"), "script default_command use FACTORY_CHAOS_CMD = '''\n  echo hi\n'''\n");
  writeFileSync(join(clone, "flows", "lib", "gh.jh"), "export script fetch use GITHUB_TOKEN NEW_KEY = 'true'\nimport script \"./x.sh\" as x use OTHER_KEY\n");
  const local = { ...config(""), isolation: "host", cloneDir: clone, flowsRel: "flows", jaiph: ["jaiph"], entry: join(clone, "flows", "factory.jh"), githubApi: "", chaosCommand: "" };
  const { args } = new Worker(local, "all").localCommand();
  const grants = args.flatMap((arg, index) => (args[index - 1] === "--env" ? [arg] : []));
  for (const key of ["FACTORY_CHAOS_CMD=", "NEW_KEY=", "OTHER_KEY="]) assert.ok(grants.includes(key), key);
  assert.equal(grants.filter((grant) => grant.startsWith("GITHUB_TOKEN")).length, 1, "a key granted already is not granted twice");
  assert.equal(args.at(-1), local.entry);

  const docker = await new Worker({ ...config("worker:1"), cloneDir: clone, flowsRel: "flows" }, "agent").dockerCommand();
  assert.ok(docker.args.includes("FACTORY_DECLARED_ENV=FACTORY_CHAOS_CMD GITHUB_TOKEN NEW_KEY OTHER_KEY"));
});

test("a worker that cannot load the clone's workflows serves the last good commit, then goes back", async (t) => {
  const state = mkdtempSync(join(tmpdir(), "factory-fallback-"));
  const clone = join(state, "clone");
  mkdirSync(join(clone, "flows"), { recursive: true });
  const git = (...argv) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...argv], { cwd: clone, encoding: "utf8" }).trim();
  const commit = (text) => {
    writeFileSync(join(clone, "flows", "factory.jh"), text);
    git("add", "-A");
    git("commit", "--quiet", "-m", text);
    return git("rev-parse", "HEAD");
  };
  git("init", "--quiet");
  const good = commit("good\n");
  const local = { ...config(""), isolation: "host", stateDir: state, cloneDir: clone, flowsRel: "flows" };
  const roots = [];
  // Stands in for jaiph serve: workflows that say "broken" do not load.
  t.mock.method(Worker.prototype, "launch", async function (root) {
    roots.push(root);
    this.url = "http://127.0.0.1:1";
    this.child = {};
    if (readFileSync(join(root, "flows", "factory.jh"), "utf8").includes("broken")) {
      this.url = "";
      this.child = null;
      throw Object.assign(new Error("worker exited with code 1 before listening"), { summary: "E_PARSE flows/factory.jh:1:1 broken" });
    }
  });
  t.mock.method(Worker.prototype, "stop", async function () { this.child = null; });
  const workers = new Workers(local);

  await workers.start();
  assert.equal(JSON.parse(readFileSync(join(state, "workflows.json"), "utf8")).all, good);
  assert.deepEqual(workers.problems(), []);

  const broken = commit("broken\n");
  await workers.host.restart();
  const served = roots.at(-1);
  assert.equal(served, join(state, "last-good", good));
  assert.equal(readFileSync(join(served, "flows", "factory.jh"), "utf8"), "good\n");
  assert.equal(statSync(join(served, "flows", "factory.jh")).mode & 0o222, 0, "the checkout is read-only");
  assert.equal(git("status", "--porcelain"), "", "the clone is untouched");
  const [problem] = workers.problems();
  assert.equal(problem.kind, "fallback");
  assert.equal(problem.commit, good);
  assert.equal(problem.failed, broken);
  assert.match(problem.error, /E_PARSE/);

  // Nothing changed in the workflows: no new attempt; a run in flight waits.
  assert.equal(await workers.recover([]), false);
  const fixed = commit("fixed\n");
  assert.equal(await workers.recover([{ run_id: "r", role: "agent" }]), false, "a local worker is not restarted under a run");
  assert.equal(await workers.recover([]), true);
  assert.equal(roots.at(-1), clone);
  assert.deepEqual(workers.problems(), []);
  assert.equal(JSON.parse(readFileSync(join(state, "workflows.json"), "utf8")).all, fixed);
  // The checkout of the commit no worker records any more goes with the next one.
  commit("broken again\n");
  await workers.host.restart();
  assert.equal(roots.at(-1), join(state, "last-good", fixed));
  assert.equal(existsSync(join(state, "last-good", good)), false);
});

test("a worker down is started again once a minute", async (t) => {
  let fail = true;
  t.mock.method(Worker.prototype, "start", async function () {
    this.triedAt = Date.now();
    if (fail) {
      this.error = "The worker could not start: E_PARSE.";
      throw new Error("no");
    }
    this.error = "";
    this.url = "http://127.0.0.1:1";
    this.child = {};
  });
  const workers = new Workers({ ...config(""), isolation: "host" });
  await workers.start();
  assert.deepEqual(workers.down, ["The worker could not start: E_PARSE."]);
  fail = false;
  assert.equal(await workers.revive(Date.now()), false);
  assert.equal(await workers.revive(Date.now() + REVIVE_MS), true);
  assert.deepEqual(workers.down, []);
});

// The landing check loads new workflows with GRANTED (contract.json "grants"),
// so both workers must grant exactly those keys, or the check and the
// workers would disagree on what loads.
test("both workers grant the keys contract.json lists, and nothing else", async () => {
  const { readFileSync } = await import("node:fs");
  const local = { ...config(""), isolation: "host", cloneDir: "/nonexistent", jaiph: ["jaiph"], entry: "/nonexistent/factory.jh", githubApi: "", chaosCommand: "" };
  const { args } = new Worker(local, "all").localCommand();
  const keys = args.flatMap((arg, index) => (args[index - 1] === "--env" ? [arg.split("=")[0]] : []));
  assert.deepEqual(keys, GRANTED);
  assert.ok(!args.includes("CLAUDE_CODE_OAUTH_TOKEN") && !args.includes("GITHUB_TOKEN"), "an unset secret is granted empty, not forwarded");

  const entrypoint = readFileSync(new URL("../../docker/worker-entrypoint.sh", import.meta.url), "utf8");
  const block = /^grants=\(\n([\s\S]*?)^\)/m.exec(entrypoint)[1];
  const granted = [...block.matchAll(/--env "?\$?\{?([A-Za-z_][A-Za-z0-9_]*)/g)].map((match) => match[1]);
  assert.deepEqual(granted.map((key) => (key === "oauth" ? "CLAUDE_CODE_OAUTH_TOKEN" : key)), GRANTED);
});

// Stage files set agent.backend and the agent flags in their own config
// blocks; Jaiph applies them from an imported module only with these set.
test("both workers let the stage files choose their agent", async () => {
  const { IMPORT_UNLOCK } = await import("./commands.mjs");
  const names = ["JAIPH_AGENT_BACKEND_IMPORT_UNLOCK", "JAIPH_AGENT_CLAUDE_FLAGS_IMPORT_UNLOCK", "JAIPH_AGENT_CURSOR_FLAGS_IMPORT_UNLOCK"];
  assert.deepEqual(Object.keys(IMPORT_UNLOCK), names);
  const local = { ...config(""), isolation: "host", cloneDir: "/nonexistent", jaiph: ["jaiph"], entry: "/nonexistent/factory.jh", githubApi: "", chaosCommand: "" };
  const { env } = new Worker(local, "all").localCommand();
  for (const name of names) assert.equal(env[name], "1", name);
  const entrypoint = readFileSync(new URL("../../docker/worker-entrypoint.sh", import.meta.url), "utf8");
  for (const name of names) assert.match(entrypoint, new RegExp(`^export ${name}=1$`, "m"), name);
});

test("with no last good commit a local worker serves the shipped workflows for the host defs only", async (t) => {
  const state = mkdtempSync(join(tmpdir(), "factory-shipped-"));
  const clone = join(state, "clone");
  const install = join(state, "install");
  mkdirSync(join(clone, "flows"), { recursive: true });
  mkdirSync(join(install, "flows"), { recursive: true });
  writeFileSync(join(install, "flows", "factory.jh"), "shipped\n");
  const git = (...argv) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...argv], { cwd: clone, encoding: "utf8" }).trim();
  const commit = (text) => {
    writeFileSync(join(clone, "flows", "factory.jh"), text);
    git("add", "-A");
    git("commit", "--quiet", "-m", text);
    return git("rev-parse", "HEAD");
  };
  git("init", "--quiet");
  const broken = commit("broken\n");
  const served = [];
  t.mock.method(Worker.prototype, "launch", async function (root, flows = join(root, "flows")) {
    served.push(flows);
    this.url = "http://127.0.0.1:1";
    this.child = {};
    if (readFileSync(join(flows, "factory.jh"), "utf8").includes("broken")) {
      this.url = "";
      this.child = null;
      throw Object.assign(new Error("worker exited with code 1 before listening"), { summary: "E_PARSE flows/factory.jh:1:1 broken" });
    }
  });
  t.mock.method(Worker.prototype, "stop", async function () { this.child = null; });
  const workers = new Workers({ ...config(""), isolation: "host", home: install, stateDir: state, cloneDir: clone, flowsRel: "flows" });

  await workers.start();
  assert.equal(served.at(-1), join(install, "flows"));
  const [problem] = workers.problems();
  assert.deepEqual([problem.kind, problem.role, problem.failed, problem.commit], ["shipped", "all", broken, ""]);
  assert.match(problem.error, /E_PARSE/);
  assert.equal(workers.up("host"), true);
  assert.equal(workers.up("agent"), false, "agent defs never run on the shipped workflows");
  assert.equal(existsSync(join(state, "workflows.json")), false, "the shipped workflows are not recorded as this repository's");
  assert.equal(await new Worker({ ...config("worker:1"), home: install, cloneDir: clone, flowsRel: "flows" }, "agent").startShipped(), false, "never in the agent container");

  // A fix comes in: back to the clone, which becomes the last good commit.
  const fixed = commit("fixed\n");
  assert.equal(await workers.recover([]), true);
  assert.equal(served.at(-1), join(clone, "flows"));
  assert.deepEqual(workers.problems(), []);
  assert.equal(workers.up("agent"), true);
  assert.equal(JSON.parse(readFileSync(join(state, "workflows.json"), "utf8")).all, fixed);
});

test("each worker logs how long it took from launch to ready", async () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-ready-"));
  // Stands in for jaiph serve: listens, says so, and answers /healthz.
  const fake = join(dir, "fake-serve.mjs");
  writeFileSync(fake, `import { createServer } from "node:http";
const server = createServer((request, response) => response.end("{}"));
server.listen(0, "127.0.0.1", () => process.stderr.write("listening on http://127.0.0.1:" + server.address().port + " now\\n"));
process.on("SIGTERM", () => process.exit(0));
`);
  const lines = [];
  const local = { ...config(""), isolation: "host", stateDir: dir, cloneDir: dir, flowsRel: "flows", jaiph: [process.execPath, fake], githubApi: "", chaosCommand: "" };
  const worker = new Worker(local, "all", (line) => lines.push(line));
  await worker.launch(dir);
  await worker.stop();
  assert.ok(lines.some((line) => /^worker listening on http:\/\/127\.0\.0\.1:\d+, ready \d+\.\d s after launch$/.test(line)), lines.join("\n"));
});

test("stop waits until children of the serve process are gone", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "factory-stop-kids-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const marker = join(dir, "kid.pid");
  const fake = join(dir, "fake-serve.mjs");
  writeFileSync(fake, `import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
const kid = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
writeFileSync(${JSON.stringify(marker)}, String(kid.pid));
const server = createServer((request, response) => response.end("{}"));
server.listen(0, "127.0.0.1", () => process.stderr.write("listening on http://127.0.0.1:" + server.address().port + " now\\n"));
process.on("SIGTERM", () => process.exit(0));
`);
  const local = { ...config(""), isolation: "host", stateDir: dir, cloneDir: dir, flowsRel: "flows", jaiph: [process.execPath, fake], githubApi: "", chaosCommand: "" };
  const worker = new Worker(local, "all");
  t.after(() => worker.stop());
  await worker.launch(dir);
  const kid = Number(readFileSync(marker, "utf8"));
  process.kill(kid, 0);
  await worker.stop();
  assert.throws(() => process.kill(kid, 0), { code: "ESRCH" });
});

test("agents retry a failed prompt briefly, not for hours", async () => {
  const { PROMPT_RETRY_DELAYS } = await import("./commands.mjs");
  assert.equal(PROMPT_RETRY_DELAYS, "15000,60000");
  const docker = await new Worker({ ...config("worker:1"), cloneDir: "/state/clone", flowsRel: "flows" }, "agent").dockerCommand();
  assert.ok(docker.args.includes("JAIPH_PROMPT_RETRY_DELAYS=15000,60000"));
});
