// The remote agent worker against a stand-in ssh (fake-ssh.mjs): what it
// runs, with which options, what it refuses, and how it comes back after the
// host or the tunnel goes away. No secret is ever on a command line.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";

import { RemoteWorker, Workers } from "../server/workers/index.mjs";
import { fakeSsh, until } from "./fake-ssh.mjs";
import { tracedKill } from "./kill.mjs";

const SECRET = "sk-ant-remote-test-secret-0123456789";
const GH = "ghp_remote_test_tracker_token_0123";
const SAFE = ["BatchMode=yes", "ControlMaster=no", "ControlPath=none", "ForwardAgent=no", "ForwardX11=no", "StrictHostKeyChecking=yes", "GlobalKnownHostsFile=/dev/null"];
const opened = [];

function setup({ isolation = "docker", settings = {}, state = {} } = {}) {
  const fake = fakeSsh(state);
  const stateDir = mkdtempSync(join(tmpdir(), "remote-state-"));
  mkdirSync(join(stateDir, "clone"));
  const configFile = join(stateDir, "factory.json");
  const write = (raw) => writeFileSync(configFile, JSON.stringify({ worker_host: "build@box", ...raw }));
  write(settings);
  const config = {
    isolation, workerImage: "jaiph-factory/worker:latest", workerMemory: "", workerHost: "build@box", workerSsh: [], configFile,
    env: { PATH: process.env.PATH, HOME: stateDir, ANTHROPIC_API_KEY: SECRET, GITHUB_TOKEN: GH, FACTORY_TOKEN: "ui-token" },
    children: [], home: "/factory", contractFile: "/factory/contract.json", stateDir, cloneDir: join(stateDir, "clone"), handoffDir: join(stateDir, "handoff"),
    scratchDir: join(stateDir, "scratch"), runsDir: join(stateDir, "runs"), contextDir: join(stateDir, "context"), archiveDir: join(stateDir, "archive"),
    flowsRel: "flows", maxConcurrent: 2, usageCommand: "", cursorCommand: "", githubApi: "", chaosCommand: "", jaiph: ["jaiph"], demo: false,
  };
  const lines = [];
  const workers = new Workers(config, (line) => lines.push(line));
  const agent = workers.agent;
  agent.programs = { ssh: fake.ssh, keyscan: fake.keyscan };
  agent.backoff = { first: 50, max: 200 };
  opened.push(workers);
  return { fake, workers, agent, write, lines, config };
}

// Pins the host key the way Accept in Settings does.
async function trust(workers) {
  await workers.agent.start().catch(() => {});
  workers.trustHost(workers.remoteInfo().key.offered);
}

afterEach(async () => {
  for (const workers of opened.splice(0)) await workers.agent.stop();
});

test("a remote worker starts over ssh with every safe option, and the tunnel with only its -L", async () => {
  const { fake, workers, agent } = setup();
  assert.ok(agent instanceof RemoteWorker);
  assert.equal(workers.host.role, "host", "the defs that write the clone stay on this machine");
  await trust(workers);
  await agent.start();
  assert.equal(agent.running, true);
  assert.equal(agent.url, `http://127.0.0.1:${agent.port}`);
  assert.deepEqual(await agent.health(), { ok: true });

  const calls = fake.calls().filter((call) => call.name === "ssh");
  const kinds = calls.map((call) => (call.tunnel ? "tunnel" : call.worker ? "worker" : call.argv.at(-1).split("'")[1]));
  assert.deepEqual(kinds.filter((kind) => kind !== "docker").slice(-2), ["tunnel", "worker"]);
  assert.ok(calls.some((call) => call.argv.at(-1).includes("'image' 'inspect'")), "the image is checked on the host first");
  for (const call of calls) {
    const options = call.argv.filter((arg, index) => call.argv[index - 1] === "-o");
    assert.deepEqual(call.argv.slice(0, 2), ["-F", "/dev/null"]);
    for (const option of SAFE) assert.ok(options.includes(option), `${option} in ${call.argv.join(" ")}`);
    assert.ok(options.includes(`UserKnownHostsFile=${join(workers.config.stateDir, "worker-ssh", "known_hosts")}`));
    if (call.tunnel) {
      assert.ok(!options.some((option) => /ClearAllForwardings/i.test(option)));
      assert.equal(call.argv.filter((arg) => arg === "-L").length, 1);
      assert.equal(call.argv[call.argv.indexOf("-L") + 1], `127.0.0.1:${agent.port}:127.0.0.1:${agent.port}`);
    } else {
      assert.ok(options.includes("ClearAllForwardings=yes"));
      assert.ok(!call.argv.includes("-L"));
    }
  }
  const worker = calls.find((call) => call.worker);
  assert.match(worker.argv.at(-1), /'docker' 'run' '--rm'/);
  assert.match(worker.argv.at(-1), /'--pull' 'never'/);
  assert.match(worker.argv.at(-1), new RegExp(`'127\\.0\\.0\\.1:${agent.port}:5247'`));
});

test("no secret is on any ssh or docker command line, in ssh's environment, the log or the status", async () => {
  const { fake, workers, agent, lines } = setup();
  await trust(workers);
  await agent.start();
  const worker = fake.calls().find((call) => call.worker);
  assert.match(worker.input, new RegExp(`^ANTHROPIC_API_KEY=${SECRET}$`, "m"), "the credential goes over stdin");
  assert.match(worker.input, new RegExp(`^JAIPH_SERVE_TOKEN=${agent.token}$`, "m"));
  assert.doesNotMatch(worker.input, /GITHUB_TOKEN|FACTORY_TOKEN/, "the tracker and UI tokens stay here");
  assert.match(worker.argv.at(-1), /'-e' 'ANTHROPIC_API_KEY'/, "docker reads it from the environment by name");
  for (const call of fake.calls()) {
    const text = JSON.stringify({ argv: call.argv, env: call.env });
    for (const secret of [SECRET, GH, agent.token, "ui-token"]) assert.ok(!text.includes(secret), `${call.name} ${call.argv.at(-1).slice(0, 40)}`);
  }
  const shown = JSON.stringify({ lines, worker: agent.lines, problems: workers.problems(), info: workers.remoteInfo() });
  for (const secret of [SECRET, GH, agent.token]) assert.ok(!shown.includes(secret));
});

test("under host isolation the host runs jaiph serve on the tunnel's port, without the tracker token", async () => {
  const { fake, workers, agent } = setup({ isolation: "host" });
  await trust(workers);
  await agent.start();
  const calls = fake.calls().filter((call) => call.name === "ssh");
  assert.ok(calls.some((call) => call.argv.at(-1).includes("command -v")), "jaiph is checked on the host first");
  const worker = calls.find((call) => call.worker).argv.at(-1);
  assert.match(worker, new RegExp(`'jaiph' 'serve' '--host' '127\\.0\\.0\\.1' '--port' '${agent.port}'`));
  assert.doesNotMatch(worker, /GITHUB_TOKEN/, "no tracker name is granted by the factory itself");
  assert.ok(!worker.includes(SECRET) && !worker.includes(GH));
  assert.match(calls.find((call) => call.worker).input, new RegExp(`^ANTHROPIC_API_KEY=${SECRET}$`, "m"));
  assert.equal(agent.path(join(workers.config.handoffDir, "x")), `${agent.base}/handoff/x`, "a process sees the handoff files where the host keeps them");
});

test("a ProxyCommand or a forward in worker_ssh is refused before ssh runs", async () => {
  for (const extra of [["-o", "ProxyCommand=nc %h %p"], ["-oproxyjump=j"], ["-L", "1:x:2"], ["-o", "LocalCommand=x"]]) {
    const { fake, workers, agent } = setup({ settings: { worker_ssh: extra } });
    await assert.rejects(agent.start(), /factory\.json is refused for the remote worker: worker_ssh may not set/);
    assert.equal(fake.calls().length, 0, JSON.stringify(extra));
    const [problem] = workers.problems();
    assert.equal(problem.reason, "settings");
    assert.match(workers.remoteInfo().settings_error, /worker_ssh may not set/);
  }
});

test("an unknown host key is offered, not trusted, until it is accepted", async () => {
  const { fake, workers, agent } = setup();
  await assert.rejects(agent.start(), /host key of box is not accepted yet/);
  assert.equal(fake.calls().filter((call) => call.name === "ssh").length, 0, "no ssh before the key is pinned");
  const info = workers.remoteInfo();
  assert.equal(info.key.accepted, "");
  assert.match(info.key.offered, /^SHA256:/);
  assert.match(agent.error, new RegExp(info.key.offered.replace(/[+/]/g, "\\$&")));
  assert.throws(() => workers.trustHost("SHA256:something-else"), /no longer on offer/);
  workers.trustHost(info.key.offered);
  assert.equal(workers.remoteInfo().key.accepted, info.key.offered);
  await agent.start();
  assert.equal(agent.running, true);
});

test("Retry now is accepted during an attempt, and that failure is due again at once", () => {
  const { workers, agent } = setup();
  agent.error = "Cannot reach build@box over ssh";
  agent.triedAt = Date.now();
  agent.failures = 2;
  let release;
  agent.starting = new Promise((done) => { release = done; });
  assert.equal(workers.retryNow(), true);
  assert.equal(agent.immediate, true);
  assert.notEqual(agent.triedAt, 0, "the attempt in flight keeps its clock until it ends");
  agent.failed(Object.assign(new Error("still down"), { reason: "unreachable" }));
  assert.equal(agent.triedAt, 0);
  assert.equal(agent.immediate, false);
  release();
});

test("an unreachable host leaves the agent worker down with a reason, backs off, and starts once it is back", async () => {
  const { fake, workers, agent, lines } = setup();
  await trust(workers);
  fake.set({ host: "down" });
  await workers.startAgent().catch(() => {});
  assert.equal(workers.up("agent"), false);
  assert.equal(workers.for("build"), agent, "agent work never goes to the worker on this machine");
  let [problem] = workers.problems().filter((entry) => entry.role === "agent");
  assert.equal(problem.kind, "down");
  assert.equal(problem.reason, "unreachable");
  assert.match(problem.error, /^Cannot reach build@box over ssh \(ssh: connect to host box port 22: Connection refused\)\. Check worker_host/);
  // Backed off: 50, then 100, then 200 ms, at most 200.
  const delays = [];
  for (let attempt = 0; attempt < 4; attempt += 1) {
    delays.push(agent.retryMs);
    assert.equal(await workers.revive(agent.triedAt + agent.retryMs - 1), false, "not before its delay");
    await workers.revive(agent.triedAt + agent.retryMs);
  }
  assert.deepEqual(delays, [50, 100, 200, 200]);
  assert.equal(lines.filter((line) => line.startsWith("Cannot reach")).length, 1, "one log line for the reason, not one per attempt");
  [problem] = workers.problems().filter((entry) => entry.role === "agent");
  assert.ok(Date.parse(problem.retry_at) > 0);

  fake.set({ host: "up" });
  assert.equal(await workers.revive(agent.triedAt + agent.retryMs), true);
  assert.equal(workers.up("agent"), true);
  assert.deepEqual(workers.problems(), []);
  assert.equal(lines.filter((line) => line.startsWith("Cannot reach")).length, 1);
});

test("a missing image, a missing ssh and a changed worker_host each say what to do", async () => {
  const { fake, workers, agent, write } = setup({ state: { image: false } });
  await trust(workers);
  await assert.rejects(agent.start(), /The worker image jaiph-factory\/worker:latest is not on build@box: build or pull it there\./);
  assert.equal(agent.reason, "image");

  fake.set({ image: true });
  agent.programs.ssh = join(fake.dir, "no-such-ssh");
  await assert.rejects(agent.start(), /ssh is not installed on this machine/);
  assert.equal(agent.reason, "ssh");

  // A new host is read on the next attempt: its key is not pinned yet.
  agent.programs.ssh = fake.ssh;
  write({ worker_host: "ops@box2", worker_ssh: ["-p", "2222"] });
  await assert.rejects(agent.start(), /host key of box2 is not accepted yet/);
  assert.equal(workers.remoteInfo().host, "ops@box2");
  assert.deepEqual(workers.remoteInfo().ssh, ["-p", "2222"]);
  workers.trustHost(workers.remoteInfo().key.offered);
  await agent.start();
  const worker = fake.calls().filter((call) => call.worker).at(-1);
  assert.equal(worker.argv.at(-2), "ops@box2");
  assert.deepEqual(worker.argv.slice(-4, -2), ["-p", "2222"]);
});

test("a dropped tunnel is opened again while the worker runs", async () => {
  const { fake, workers, agent } = setup();
  await trust(workers);
  await agent.start();
  const first = fake.calls().filter((call) => call.tunnel).at(-1);
  tracedKill("remote-worker dropped tunnel", first.pid, "SIGTERM");
  await until(async () => !(await agent.health()));
  await until(() => fake.calls().filter((call) => call.tunnel).length === 2);
  await until(async () => Boolean(await agent.health()));
  const second = fake.calls().filter((call) => call.tunnel).at(-1);
  assert.notEqual(second.pid, first.pid);
  assert.deepEqual(second.argv, first.argv, "the same tunnel, to the same port");
  assert.equal(agent.running, true);
});

test("on the host, the wrapper takes the environment from stdin and stops the worker when stdin closes", async () => {
  const { spawn } = await import("node:child_process");
  const { WRAPPER } = await import("../server/workers/remote.mjs");
  const run = (script, input, close) => new Promise((done) => {
    const child = spawn("sh", ["-c", WRAPPER, "jaiph-factory-worker", "sh", "-c", script], { stdio: ["pipe", "ignore", "pipe"], env: { PATH: process.env.PATH } });
    let err = "";
    child.stderr.on("data", (chunk) => {
      err += chunk;
      if (close && err.includes("\n")) child.stdin.end();
    });
    child.on("exit", (code) => done({ code, err }));
    child.stdin.write(input);
  });
  const started = Date.now();
  const stopped = await run('echo "key=$SECRET_KEY other=${OTHER-unset}" >&2; sleep 30', `SECRET_KEY=${SECRET} with spaces\n\nOTHER=x\n`, true);
  assert.equal(stopped.err.split("\n")[0], `key=${SECRET} with spaces other=unset`, "only the lines before the blank line are read");
  assert.ok(Date.now() - started < 10000, "closing stdin stops the worker");
  const exited = await run("exit 3", "\n", false);
  assert.equal(exited.code, 3, "the worker's own exit ends the session with its code");
});
