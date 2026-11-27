// A host schedule's env values reach that schedule's run and nothing else:
// not the shared host worker, not another schedule, not the agent container.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { Worker, Workers } from "./index.mjs";

const TOKEN = "sched-secret-9f3a2c1b";
const OTHER = "other-secret-9f3a2c1b";

const FLOW = `script show use SCHED_TOKEN OTHER_TOKEN = python3'''
  import os, sys
  token = os.environ.get("SCHED_TOKEN") or ""
  other = os.environ.get("OTHER_TOKEN") or ""
  sys.stderr.write("leak %s %s\\n" % (token, other))
  sys.stdout.write("TOKEN=[%s] OTHER=[%s]" % (token, other))
'''

export def listed(target, branch) {
  return show()
}

export def unlisted(target, branch) {
  return show()
}
`;

function jaiphCommand() {
  return (process.env.FACTORY_JAIPH ?? "jaiph").split(/\s+/).filter(Boolean);
}

function hostPath() {
  const jaiph = jaiphCommand()[0];
  const rest = process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin";
  return jaiph.includes("/") ? `${dirname(jaiph)}:${rest}` : rest;
}

function layout(env = { SCHED_TOKEN: TOKEN, OTHER_TOKEN: OTHER }) {
  // Short, so jaiph's Unix socket path stays under the 104-byte limit.
  const state = mkdtempSync(join("/tmp", "se-"));
  const clone = join(state, "clone");
  mkdirSync(join(clone, "flows"), { recursive: true });
  writeFileSync(join(clone, "flows", "factory.jh"), FLOW);
  const schedules = [
    { id: "one", def: "listed", worker: "host", env: ["SCHED_TOKEN"] },
    { id: "two", def: "listed", worker: "host", env: ["OTHER_TOKEN"] },
    { id: "plain", def: "unlisted", worker: "host" },
  ];
  const config = {
    isolation: "host",
    workerImage: "worker:1",
    workerMemory: "",
    env: { PATH: hostPath(), HOME: state, ...env },
    shipEnv: [],
    schedules,
    children: [],
    home: state,
    stateDir: state,
    cloneDir: clone,
    handoffDir: join(state, "handoff"),
    scratchDir: join(state, "scratch"),
    runsDir: join(state, "runs"),
    contextDir: join(state, "context"),
    archiveDir: join(state, "archive"),
    flowsRel: "flows",
    maxConcurrent: 2,
    usageCommand: "",
    cursorCommand: "",
    githubApi: "",
    chaosCommand: "",
    contractFile: join(state, "contract.json"),
    jaiph: jaiphCommand(),
    demo: false,
  };
  return { state, config };
}

const envArgs = (args) => args.flatMap((arg, index) => (args[index - 1] === "--env" ? [arg] : []));

async function finished(worker, run) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const got = await worker.getRun(run.run_id);
    if (got && got.status !== "running") return got;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(`run ${run.run_id} did not finish`);
}

function filesUnder(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath ?? entry.path, entry.name));
}

test("a schedule's env values are forwarded to its own serve and to no other worker's command", async () => {
  const { config } = layout();
  const shared = new Worker(config, "host").localCommand();
  assert.equal(shared.env.SCHED_TOKEN, undefined);
  assert.equal(shared.env.OTHER_TOKEN, undefined);
  const agent = await new Worker(config, "agent").dockerCommand();
  assert.equal(agent.env.SCHED_TOKEN, undefined);
  assert.equal(agent.args.join("\n").includes(TOKEN), false);

  const own = new Worker(config, "host");
  own.shipGrants = { SCHED_TOKEN: TOKEN };
  const command = own.localCommand();
  assert.equal(command.env.SCHED_TOKEN, TOKEN);
  assert.equal(command.env.OTHER_TOKEN, undefined, "a name this schedule does not list is not forwarded");
  assert.equal(command.args.join("\n").includes(TOKEN), false, "the value is forwarded, not placed on the command");
  const grants = envArgs(command.args);
  assert.ok(grants.includes("SCHED_TOKEN"), grants.join(" "));
  assert.ok(grants.includes("OTHER_TOKEN="), "an unlisted declared key is granted empty");
});

test("a listed key reaches only that schedule's run, and the value stays out of logs and the shared runs directory", { timeout: 120000 }, async () => {
  const { config } = layout();
  const workers = new Workers(config);
  try {
    await workers.start();
    assert.ok(workers.host.running, workers.host.error);
    const [one, two, plain] = config.schedules;
    const onOne = await workers.forSchedule(one);
    const onTwo = await workers.forSchedule(two);
    assert.notEqual(onOne, onTwo, "each schedule that lists env has its own serve");
    assert.equal(await workers.forSchedule(one), onOne, "the serve is reused while its values stay the same");

    const runOne = await onOne.invoke("listed", { target: "t", branch: "main" }, "one");
    workers.track(onOne, runOne.run_id);
    const runTwo = await onTwo.invoke("listed", { target: "t", branch: "main" }, "two");
    workers.track(onTwo, runTwo.run_id);
    const shared = await finished(workers.host, await workers.invoke("unlisted", { target: "t", branch: "main" }, "plain"));
    assert.equal(workers.byRun({ role: "host", run_id: runOne.run_id }), onOne);
    assert.equal((await finished(onOne, runOne)).result_text, "TOKEN=[sched-secret-9f3a2c1b] OTHER=[]");
    assert.equal((await finished(onTwo, runTwo)).result_text, "TOKEN=[] OTHER=[other-secret-9f3a2c1b]");
    assert.equal(shared.result_text, "TOKEN=[] OTHER=[]", "an unlisted key does not reach a run of another schedule on the shared worker");
    assert.equal(plain.env, undefined);

    const lines = workers.lines.join("\n");
    assert.equal(lines.includes(TOKEN), false);
    assert.equal(lines.includes(OTHER), false);
    // Agents read the runs directory; a run holding a value is kept elsewhere.
    for (const file of config.runsDir ? filesUnder(config.stateDir).filter((path) => path.startsWith(config.runsDir)) : []) {
      assert.equal(readFileSync(file, "utf8").includes(TOKEN), false, file);
    }
  } finally {
    await workers.stop();
  }
});

test("a schedule's serve is replaced when its value changes", { timeout: 120000 }, async () => {
  const { config } = layout();
  const workers = new Workers(config);
  try {
    await workers.start();
    const first = await workers.forSchedule(config.schedules[0]);
    config.env.SCHED_TOKEN = "changed-secret-9f3a2c1b";
    const second = await workers.forSchedule(config.schedules[0]);
    assert.notEqual(second, first);
    assert.equal(first.running, false, "the old serve is stopped");
    const run = await second.invoke("listed", { target: "t", branch: "main" }, "one");
    assert.equal((await finished(second, run)).result_text, "TOKEN=[changed-secret-9f3a2c1b] OTHER=[]");
  } finally {
    await workers.stop();
  }
});
