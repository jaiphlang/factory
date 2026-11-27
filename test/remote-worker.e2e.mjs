// Opt-in: `npm run test:remote-worker` starts the default worker image on a
// real host over ssh, through the real OpenSSH client. It is not part of
// `npm test`, and skips unless FACTORY_TEST_SSH_HOST names the host:
//
//   FACTORY_TEST_SSH_HOST=build@box npm run test:remote-worker
//   FACTORY_TEST_SSH_ARGS='["-p","2222","-i","/path/key"]'   optional worker_ssh
//
// The host needs Docker with jaiph-factory/worker:latest. Its factory files,
// context and archive mounts must still be at this machine's paths (this
// checkout): a container with sshd and this machine's Docker socket, or a
// host on a shared filesystem. The clone, scratch clones and runs are the
// host's own. See docs/isolation.md.
//
// After the worker is up it builds one issue with the stand-in agent: the
// run's status and journal are read through the tunnel, and its patch is
// fetched and lands through the gates.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const host = process.env.FACTORY_TEST_SSH_HOST ?? "";
const extra = JSON.parse(process.env.FACTORY_TEST_SSH_ARGS || "[]");
let app;
let repo;

after(async () => {
  await app?.stop();
  if (repo) rmSync(repo, { recursive: true, force: true });
});

test("the default worker image starts on a real host over ssh", { skip: host ? false : "set FACTORY_TEST_SSH_HOST to run it", timeout: 300000 }, async () => {
  const { start } = await import("../server/main.mjs");
  const { initRepository } = await import("../server/workspace/index.mjs");
  repo = mkdtempSync(join(tmpdir(), "factory-remote-e2e-"));
  const git = (...argv) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...argv], { cwd: repo, encoding: "utf8" });
  git("init", "--quiet", "--initial-branch", "main");
  writeFileSync(join(repo, "README.md"), "# remote e2e\n");
  initRepository(repo, { check: "true" });
  const file = join(repo, ".jaiph", "factory", "factory.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), worker_host: host, worker_ssh: extra }, null, 2));
  git("add", "-A");
  git("commit", "--quiet", "-m", "init");
  app = await start({ ...process.env, FACTORY_WORKSPACE: repo, FACTORY_PORT: "0", FACTORY_TOKEN: "", FACTORY_ISOLATION: "docker", FACTORY_SUPERVISED: "", FACTORY_DEMO: "1", FACTORY_WORKER_IMAGE: "" });
  const base = `http://127.0.0.1:${app.config.port}`;
  const status = async () => (await fetch(`${base}/api/status`)).json();

  // The first contact offers the host key; the test accepts it as you would in Settings.
  const offered = (await status()).worker_remote.key.offered;
  assert.match(offered, /^SHA256:/, JSON.stringify((await status()).worker.problems));
  const trusted = await fetch(`${base}/api/worker/trust`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fingerprint: offered }) });
  assert.equal(trusted.status, 202);
  const end = Date.now() + 240000;
  while (!app.workers.up("agent")) {
    assert.ok(Date.now() < end, `the agent worker did not start: ${JSON.stringify((await status()).worker.problems)}`);
    await new Promise((done) => setTimeout(done, 1000));
  }
  assert.ok(await app.workers.agent.health(), "the worker answers through the tunnel");
  assert.ok((await app.workers.agent.defs()).length > 0, "and serves the workflows");

  // A run on the host, and its patch.
  const created = await fetch(`${base}/api/issues`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "Record the first remote issue", body: "Add a line." }) });
  const { id } = await created.json();
  let runKey = "";
  const landing = Date.now() + 240000;
  let issue;
  for (;;) {
    issue = await (await fetch(`${base}/api/issues/${id}`)).json();
    const run = issue.runs?.find((item) => item.def === "build");
    runKey ||= run ? app.runs.keyForRunId(run.run_id, { def: "build" }) ?? "" : "";
    if (["done", "attention"].includes(issue.state)) break;
    assert.ok(Date.now() < landing, `the issue did not land: ${issue.state}`);
    await new Promise((done) => setTimeout(done, 1000));
  }
  assert.equal(issue.state, "done", issue.error);
  assert.ok(runKey, "the build run is known here");
  assert.equal(app.runs.summarize(runKey).status, "succeeded", "its journal was read through the tunnel");
  assert.match(await (await fetch(`${base}/api/issues/${id}/patch`)).json(), /\+\+\+ b\/FACTORY_DEMO\.md/, "its patch landed through the gates");
});
