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
