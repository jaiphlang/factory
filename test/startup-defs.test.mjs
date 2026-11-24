// At startup the factory reads the defs its workers serve. With every worker
// healthy, a failure to read them stops the start with one plain sentence
// (not a misleading "does not export" about a schedule); while a worker is
// degraded it is expected, and the factory starts anyway.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { Factory } from "../server/factory/index.mjs";
import { start } from "../server/main.mjs";
import { Workers } from "../server/workers/index.mjs";
import { initRepository } from "../server/workspace/index.mjs";

const home = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function scratchRepo() {
  const repo = mkdtempSync(join(tmpdir(), "factory-defs-"));
  const git = (...argv) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...argv], { cwd: repo });
  git("init", "--quiet", "--initial-branch", "main");
  writeFileSync(join(repo, "README.md"), "# defs\n");
  initRepository(repo, { check: "true" });
  git("add", "-A");
  git("commit", "--quiet", "-m", "init");
  return repo;
}

const env = (repo, isolation) => ({
  ...process.env,
  FACTORY_WORKSPACE: repo,
  FACTORY_PORT: "0",
  FACTORY_TOKEN: "",
  FACTORY_TICK_MS: "150",
  FACTORY_ISOLATION: isolation,
  FACTORY_WORKER_IMAGE: "jaiph-factory-test/missing:never-built",
  FACTORY_SUPERVISED: "",
  FACTORY_JAIPH: process.env.FACTORY_JAIPH ?? "jaiph",
  FACTORY_USAGE_CMD: `python3 ${join(home, "demo", "fake-usage")} ${join(repo, "usage")}`,
});

const unreadable = async () => { throw new Error("worker GET /defs: 500 boom\nstack line"); };

test("with healthy workers, defs that cannot be read stop the start in one plain sentence", async (t) => {
  const repo = scratchRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  t.mock.method(Factory.prototype, "loadDefs", unreadable);
  const stop = t.mock.method(Workers.prototype, "stop");
  await assert.rejects(start(env(repo, "host")), (error) => {
    assert.equal(error.message, "The worker started but could not list its defs: worker GET /defs: 500 boom.");
    return true;
  });
  assert.equal(stop.mock.callCount(), 1, "the workers it started are stopped");
});

test("with a worker degraded, defs that cannot be read do not stop the start", async (t) => {
  const repo = scratchRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  t.mock.method(Factory.prototype, "loadDefs", unreadable);
  const app = await start(env(repo, "docker"));
  t.after(() => app.stop());
  assert.equal(app.workers.problems()[0].kind, "down");
  assert.equal((await fetch(`http://127.0.0.1:${app.config.port}/`)).status, 200);
});
