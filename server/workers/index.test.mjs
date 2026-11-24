// The agent container runs the image this process resolved at start, never
// pulls one, and a missing image stops the start with a clear error.

import assert from "node:assert/strict";
import { test } from "node:test";

import { Worker, Workers } from "./index.mjs";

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
  flowsRel: ".jaiph/factory/flows",
  maxConcurrent: 2,
  usageCommand: "",
  demo: false,
});

test("the agent container runs the resolved image and never pulls it", async () => {
  const { args, env } = await new Worker(config("registry.example/team/worker:7"), "agent").dockerCommand();
  assert.equal(args.at(-1), "registry.example/team/worker:7");
  assert.equal(args[args.indexOf("--pull") + 1], "never");
  assert.equal(env.FACTORY_SUPERVISED, undefined, "a worker is not supervised by our launcher");
  assert.equal(env.FACTORY_TOKEN, undefined);
});

test("a missing worker image fails the start and names the image", async () => {
  const workers = new Workers(config("jaiph-factory-test/missing:never-built"));
  await assert.rejects(workers.start(), /the worker image jaiph-factory-test\/missing:never-built is not on this machine; build or pull it/);
  assert.equal(workers.host.child, null, "no worker was started");
});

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

test("keys newer workflows declare are granted empty, so the worker still starts", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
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
