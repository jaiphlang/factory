// The final fallback: a factory whose workflows do not load from its first
// start has no last good commit, so its local worker serves the workflows
// shipped with this installation, for the host defs only. Agent work waits,
// a sync brings the fix in, and the worker goes back to the clone.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { start } from "../server/main.mjs";
import { initStubRepository, stubFlows } from "./stub-flows.mjs";

const home = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repo = mkdtempSync(join(tmpdir(), "factory-shipped-"));
const git = (...argv) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...argv], { cwd: repo, encoding: "utf8" }).trim();
let app;
let base;

const status = async () => (await fetch(`${base}/api/status`)).json();

async function waitFor(what, probe, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await new Promise((done) => setTimeout(done, 150));
  }
  return assert.fail(`timed out waiting for ${what}`);
}

before(async () => {
  git("init", "--quiet", "--initial-branch", "main");
  writeFileSync(join(repo, "README.md"), "# shipped\n");
  initStubRepository(repo, { check: "true" });
  appendFileSync(join(repo, ".jaiph", "factory", "flows", "factory.jh"), "\nthis is not jaiph\n");
  git("add", "-A");
  git("commit", "--quiet", "-m", "init with broken workflows");
  app = await start({
    ...process.env,
    FACTORY_WORKSPACE: repo,
    FACTORY_PORT: "0",
    FACTORY_TOKEN: "",
    FACTORY_TICK_MS: "150",
    FACTORY_ISOLATION: "host",
    FACTORY_DEMO: "1",
    FACTORY_SHIPPED_FLOWS: stubFlows,
    FACTORY_WORKER_IMAGE: "",
    FACTORY_SUPERVISED: "",
    FACTORY_JAIPH: process.env.FACTORY_JAIPH ?? "jaiph",
    FACTORY_USAGE_CMD: `python3 ${join(home, "demo", "fake-usage")} ${join(repo, "usage")}`,
  });
  base = `http://127.0.0.1:${app.config.port}`;
});

after(async () => {
  await app?.stop();
  rmSync(repo, { recursive: true, force: true });
});

test("with no last good commit the worker serves the shipped host defs until a sync brings the fix", async () => {
  const [problem] = (await status()).worker.problems;
  assert.equal(problem.kind, "shipped");
  assert.equal(problem.role, "all");
  assert.equal(problem.failed, execFileSync("git", ["rev-parse", "HEAD"], { cwd: app.config.cloneDir, encoding: "utf8" }).trim());
  assert.match(problem.error, /E_/);
  assert.ok((await app.workers.host.defs()).some((def) => def.name === "sync"), "the shipped defs are served");
  assert.equal(app.workers.up("host"), true);
  assert.equal(app.workers.up("agent"), false, "agent defs never run on the shipped workflows");

  // Agent work waits, and says why; one issue asks for the fix.
  const created = await (await fetch(`${base}/api/issues`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "Add a line", body: "x" }) })).json();
  const held = await waitFor("the idle reason", async () => ((await status()).idle?.code === "worker_shipped" ? await status() : null));
  assert.match(held.idle.text, /shipped ones for syncing and landing only/);
  assert.equal((await (await fetch(`${base}/api/issues/${created.id}`)).json()).state, "queued");
  assert.equal(held.in_flight.length, 0);
  assert.ok(held.worker.issue, "one issue fixes the workflows");

  // You fix the workflows on your branch: the sync takes it, and the worker goes back to the clone.
  writeFileSync(join(repo, ".jaiph", "factory", "flows", "factory.jh"), readFileSync(join(stubFlows, "factory.jh")));
  git("commit", "--quiet", "-am", "Fix the workflows");
  await waitFor("the worker to serve the clone again", async () => (await status()).worker.problems.length === 0);
  assert.equal(app.workers.host.fallback, null);
  const record = JSON.parse(readFileSync(join(app.config.stateDir, "workflows.json"), "utf8"));
  assert.equal(record.all, git("rev-parse", "HEAD"), "the fix is the first good commit");
  assert.equal(app.workers.up("agent"), true);
});
