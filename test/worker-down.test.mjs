// An agent worker that cannot start does not stop the factory: its UI and
// API come up, the status says in one sentence why agent work waits, and the
// host worker still syncs. Integrate runs on the agent worker, so an approved
// patch waits for it. Runs its own factory under Docker
// isolation with an image that is not there.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { start } from "../server/main.mjs";
import { initStubRepository } from "./stub-flows.mjs";

const home = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repo = mkdtempSync(join(tmpdir(), "factory-down-"));
const git = (...argv) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...argv], { cwd: repo, encoding: "utf8" });
let app;
let base;

before(async () => {
  git("init", "--quiet", "--initial-branch", "main");
  writeFileSync(join(repo, "README.md"), "# down\n");
  initStubRepository(repo, { check: "true" });
  git("add", "-A");
  git("commit", "--quiet", "-m", "init");
  app = await start({
    ...process.env,
    FACTORY_WORKSPACE: repo,
    FACTORY_PORT: "0",
    FACTORY_TOKEN: "",
    FACTORY_TICK_MS: "150",
    FACTORY_ISOLATION: "docker",
    FACTORY_WORKER_IMAGE: "jaiph-factory-test/missing:never-built",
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

test("the factory starts and serves its UI when the agent worker cannot start", async () => {
  const page = await fetch(`${base}/`);
  assert.equal(page.status, 200);
  const status = await (await fetch(`${base}/api/status`)).json();
  const [problem] = status.worker.problems;
  assert.equal(problem.kind, "down");
  assert.equal(problem.role, "agent");
  assert.match(problem.error, /^The worker image jaiph-factory-test\/missing:never-built is not on this machine: build or pull it/);
  assert.equal(app.workers.host.running, true, "the host worker still runs");

  // With work waiting, the idle reason says why nothing starts.
  const created = await fetch(`${base}/api/issues`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "Add a line", body: "x" }) });
  assert.equal(created.status, 201);
  await new Promise((done) => setTimeout(done, 500));
  const after = await (await fetch(`${base}/api/status`)).json();
  assert.equal(after.idle.code, "worker_down");
  assert.match(after.idle.text, /not on this machine.*Agent work waits until it starts/);
  assert.equal(after.in_flight.length, 0);
  assert.equal(after.last_error, "");
});

test("with only the agent worker down, a sync still runs and an approved patch waits for Integrate", async () => {
  const clone = app.config.cloneDir;
  const inClone = (...argv) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...argv], { cwd: clone, encoding: "utf8" }).trim();
  // An approved patch on the clone's commit.
  const head = inClone("rev-parse", "HEAD");
  const scratch = mkdtempSync(join(tmpdir(), "factory-down-patch-"));
  execFileSync("git", ["clone", "--quiet", clone, scratch]);
  writeFileSync(join(scratch, "LANDED.md"), "landed\n");
  const inScratch = (...argv) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...argv], { cwd: scratch, encoding: "utf8" });
  inScratch("add", "-A");
  inScratch("commit", "--quiet", "-m", "Add LANDED.md");
  const issue = await app.store.createIssue({ title: "Land while the agent is down", body: "x", state: "approved" });
  await app.store.savePatch(issue.id, inScratch("format-patch", "-1", "--stdout"));
  await app.store.update(issue, (draft) => {
    draft.patch = { stage: "merged", base_sha: head, files: 1, insertions: 1, deletions: 0, paths: ["LANDED.md"], check: "" };
  });
  rmSync(scratch, { recursive: true, force: true });


  // A commit on your branch: the sync brings it into the clone.
  writeFileSync(join(repo, "SYNCED.md"), "synced\n");
  git("add", "SYNCED.md");
  git("commit", "--quiet", "-m", "Add SYNCED.md");
  await waitFor(async () => inClone("ls-files", "SYNCED.md") === "SYNCED.md");
  const waiting = await (await fetch(`${base}/api/issues/${issue.id}`)).json();
  assert.equal(waiting.state, "approved", "Integrate needs the agent worker");
  assert.equal(inClone("ls-files", "LANDED.md"), "");
  const status = await (await fetch(`${base}/api/status`)).json();
  assert.equal(status.worker.problems[0].role, "agent", "the agent worker is still down");
  assert.equal(status.last_error, "");
});

async function waitFor(probe, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await new Promise((done) => setTimeout(done, 150));
  }
  return assert.fail("timed out");
}
