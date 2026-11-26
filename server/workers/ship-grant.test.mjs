// ship_env values reach the ship run and nothing else: not the host worker,
// not an agent def, not pull_into, and not the agent container's environment.

import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { Worker, Workers } from "./index.mjs";

const SECRET = "ship-secret-9f3a2c1b";
const CURSOR = "cursor-secret-9f3a2c1b";
const OPENAI = "openai-secret-9f3a2c1b";

const FLOW = `script show use SHIP_TOKEN UNLISTED = python3'''
  import os, sys
  token = os.environ.get("SHIP_TOKEN") or ""
  other = os.environ.get("UNLISTED") or ""
  sys.stderr.write("leak %s %s\\n" % (token, other))
  sys.stdout.write("SHIP=[%s] OTHER=[%s]" % (token, other))
'''

export def ship(target, branch) {
  return show()
}

export def pull_into(target, branch) {
  return show()
}

export def other(target, branch) {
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

function layout() {
  // `/tmp` stays short on macOS (`/private/tmp/...`); `os.tmpdir()` under
  // `/var/folders` can make jaiph's Unix socket longer than the 104-byte limit.
  const state = mkdtempSync(join("/tmp", "sg-"));
  const clone = join(state, "clone");
  mkdirSync(join(clone, "flows"), { recursive: true });
  writeFileSync(join(clone, "flows", "factory.jh"), FLOW);
  const config = {
    isolation: "host",
    workerImage: "worker:1",
    workerMemory: "",
    env: { PATH: hostPath(), HOME: state, SHIP_TOKEN: SECRET, CURSOR_API_KEY: CURSOR, OPENAI_API_KEY: OPENAI },
    shipEnv: ["SHIP_TOKEN", "CURSOR_API_KEY"],
    shipSecrets: [SECRET, CURSOR],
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
  return { state, clone, config };
}

const envArgs = (args) => args.flatMap((arg, index) => (args[index - 1] === "--env" ? [arg] : []));

test("ship_env values are granted only on the ship worker's command", async () => {
  const { config } = layout();
  const host = new Worker(config, "all").localCommand();
  assert.equal(host.env.SHIP_TOKEN, undefined);
  assert.equal(host.env.CURSOR_API_KEY, undefined, "a listed agent credential is taken off the worker that runs agents");
  assert.equal(host.env.OPENAI_API_KEY, OPENAI, "an agent credential that is not listed stays");
  assert.equal(host.args.join("\n").includes(SECRET), false);
  assert.equal(host.args.join("\n").includes(CURSOR), false);

  const scripts = new Worker(config, "host").localCommand();
  assert.equal(scripts.env.SHIP_TOKEN, undefined);
  assert.equal(scripts.env.OPENAI_API_KEY, undefined, "the host worker holds no agent credentials");

  const ship = new Worker({ ...config, shipGrants: undefined }, "host");
  ship.shipGrants = { SHIP_TOKEN: SECRET, CURSOR_API_KEY: CURSOR };
  const granted = ship.localCommand();
  assert.equal(granted.env.SHIP_TOKEN, SECRET);
  assert.equal(granted.env.CURSOR_API_KEY, CURSOR);
  assert.equal(granted.args.join("\n").includes(SECRET), false, "the value is forwarded, not placed on the command");
  assert.equal(granted.args.join("\n").includes(CURSOR), false);
  const grants = envArgs(granted.args);
  assert.ok(grants.includes("SHIP_TOKEN"), grants.join(" "));
  assert.ok(grants.includes("UNLISTED="), "an unlisted declared key is granted empty");
  assert.equal(grants.filter((grant) => grant === "SHIP_TOKEN" || grant.startsWith("SHIP_TOKEN=")).length, 1);

  const agent = await new Worker(config, "agent").dockerCommand();
  assert.equal(agent.env.SHIP_TOKEN, undefined);
  assert.equal(agent.env.CURSOR_API_KEY, undefined);
  assert.equal(agent.env.OPENAI_API_KEY, OPENAI);
  assert.equal(agent.args.join("\n").includes(SECRET), false);
  assert.equal(agent.args.join("\n").includes(CURSOR), false);
  assert.ok(agent.args.includes("OPENAI_API_KEY"));
});

async function finished(worker, run) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const got = await worker.getRun(run.run_id);
    if (got && got.status !== "running") return got;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(`run ${run.run_id} did not finish`);
}

function listening(worker) {
  if (worker.running) return;
  throw new Error(worker.error || `${worker.label} is not running`);
}

test("a ship_env value reaches the ship run and no other def", { timeout: 120000 }, async () => {
  const { config } = layout();
  const workers = new Workers(config);
  try {
    await workers.start();
    listening(workers.host);
    const pull = await finished(workers.host, await workers.invoke("pull_into", { target: "t", branch: "main" }, "pull"));
    const agent = await finished(workers.host, await workers.invoke("other", { target: "t", branch: "main" }, "other"));
    const shipRun = await workers.invoke("ship", { target: "t", branch: "main" }, "ship");
    assert.equal(workers.byRun({ role: "host", run_id: shipRun.run_id }), workers.ship);
    const ship = await finished(workers.ship, shipRun);
    assert.equal(pull.result_text, "SHIP=[] OTHER=[]");
    assert.equal(agent.result_text, "SHIP=[] OTHER=[]");
    assert.equal(ship.result_text, `SHIP=[${SECRET}] OTHER=[]`);
    assert.equal(workers.lines.join("\n").includes(SECRET), false);
    assert.equal(workers.lines.join("\n").includes(CURSOR), false);
  } finally {
    await workers.stop();
  }
});
