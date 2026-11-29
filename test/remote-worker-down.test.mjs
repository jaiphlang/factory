// A factory whose agent worker is on another host (worker_host) keeps
// serving while that worker is down: the status, the idle reason and one
// Activity line say why, agent work waits and never runs here, and the worker
// starts without a restart once its key is accepted and the host answers.
// ssh is a stand-in (fake-ssh.mjs), first on the factory's PATH.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { start } from "../server/main.mjs";
import { initRepository } from "../server/workspace/index.mjs";
import { fakeSsh, until } from "./fake-ssh.mjs";

const repo = mkdtempSync(join(tmpdir(), "factory-remote-"));
const git = (...argv) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...argv], { cwd: repo, encoding: "utf8" });
const fake = fakeSsh();
let app;
let base;
const get = async (path) => (await fetch(`${base}/api${path}`)).json();
const post = (path, body = {}) => fetch(`${base}/api${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const lines = async (text) => (await get("/activity")).events.filter((event) => event.text.includes(text));

before(async () => {
  git("init", "--quiet", "--initial-branch", "main");
  writeFileSync(join(repo, "README.md"), "# remote\n");
  initRepository(repo, { check: "true" });
  const file = join(repo, ".jaiph", "factory", "factory.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), worker_host: "build@box" }, null, 2));
  git("add", "-A");
  git("commit", "--quiet", "-m", "init");
  app = await start({
    ...process.env,
    PATH: `${fake.dir}:${process.env.PATH}`,
    FACTORY_WORKSPACE: repo,
    FACTORY_PORT: "0",
    FACTORY_TOKEN: "",
    FACTORY_TICK_MS: "100",
    FACTORY_ISOLATION: "host",
    FACTORY_SUPERVISED: "",
    FACTORY_JAIPH: process.env.FACTORY_JAIPH ?? "jaiph",
  });
  app.workers.agent.backoff = { first: 100, max: 400 };
  base = `http://127.0.0.1:${app.config.port}`;
});

after(async () => {
  await app?.stop();
  rmSync(repo, { recursive: true, force: true });
});

test("with the host key not accepted, the factory serves and agent work waits with the reason", async () => {
  assert.equal((await fetch(`${base}/`)).status, 200);
  const status = await get("/status");
  const [problem] = status.worker.problems;
  assert.deepEqual([problem.role, problem.kind, problem.reason], ["agent", "down", "untrusted"]);
  assert.match(problem.error, /^The host key of box is not accepted yet\. Compare SHA256:\S+ with the host's own fingerprint, then accept it in Settings\.$/);
  assert.equal(app.workers.host.running, true, "the host worker runs here");
  assert.equal(app.workers.host.role, "host", "and serves only the defs that write the clone");
  assert.equal(status.worker_remote.host, "build@box");
  assert.match(status.worker_remote.key.offered, /^SHA256:/);
  assert.equal(status.worker_remote.key.accepted, "");

  assert.equal((await post("/issues", { title: "Add a line", body: "x" })).status, 201);
  await until(async () => (await get("/status")).idle?.code === "worker_down");
  const idle = (await get("/status")).idle;
  assert.match(idle.text, /not accepted yet.*Agent work waits until it starts; the factory tries again in \d+s\./);
  assert.equal(app.store.state.active.length, 0, "nothing runs on this machine in its place");
  // Several attempts later, still one Activity line.
  await new Promise((done) => setTimeout(done, 800));
  assert.equal((await lines("cannot use the agent worker on build@box")).length, 1);
});

test("an unreachable host says so in place; once it answers the worker starts without a restart", async () => {
  // The key on offer is read while the host answers; under load that can lag.
  let remote = null;
  await until(async () => {
    remote = (await get("/status")).worker_remote;
    return Boolean(remote?.key?.offered);
  });
  fake.set({ host: "down" });
  assert.equal((await post("/worker/trust", { fingerprint: "SHA256:not-the-one" })).status, 409);
  assert.equal((await post("/worker/trust", { fingerprint: remote.key.offered })).status, 202);
  await until(async () => (await get("/status")).worker.problems[0]?.reason === "unreachable");
  const { worker } = await get("/status");
  // The ssh start or the host-key read may notice first; both say the host is unreachable.
  assert.match(worker.problems[0].error, /^Cannot reach build@box (over ssh|to read its host key)/);
  assert.equal((await get("/status")).worker_remote.key.accepted, remote.key.offered);
  // 409 while an attempt is under way; it is accepted once the worker waits again.
  await until(async () => (await post("/worker/retry")).status === 202);
  await new Promise((done) => setTimeout(done, 600));
  assert.equal((await lines("cannot use the agent worker on build@box")).length, 1, "no line per attempt or per new reason");
  assert.equal((await lines("accepted the host key")).length, 1);

  // Nothing new starts once it is up: only the reconnection is checked here.
  await post("/pause", { paused: true });
  fake.set({ host: "up" });
  await until(() => app.workers.up("agent"), 10000);
  const status = await get("/status");
  assert.deepEqual(status.worker.problems, []);
  assert.equal(status.worker_remote.state, "up");
  await until(async () => (await lines("connected to the agent worker on build@box")).length === 1);
  assert.equal((await post("/worker/retry")).status, 409, "nothing to retry while it runs");
  assert.ok(fake.calls().some((call) => call.worker), "the worker ran on the host");
});
