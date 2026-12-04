// A child reads a sibling's landed snapshot and cannot write it. The sibling
// is named in context. One that is not named is not mounted. An unknown
// sibling is a plain note, and the factory stays up.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { after, test } from "node:test";

import { start } from "../server/main.mjs";
import { initStubRepository } from "./stub-flows.mjs";
import { Worker } from "../server/workers/index.mjs";
import { contextEntries } from "../server/workers/containers.mjs";

const PARENT = "parent-token-for-siblings";
const SIB = "sib-token-for-siblings";
const OTHER = "other-token-for-siblings";
const dirs = [];
const apps = [];

const settings = {
  FACTORY_PORT: "0",
  FACTORY_DEMO: "1",
  FACTORY_TICK_MS: "150",
  FACTORY_ISOLATION: "host",
  FACTORY_SUPERVISED: "",
  FACTORY_WORKER_IMAGE: "",
  FACTORY_MAX_CONCURRENT: "",
  ANTHROPIC_API_KEY: "",
  CLAUDE_CODE_OAUTH_TOKEN: "",
  CURSOR_API_KEY: "",
  OPENAI_API_KEY: "",
  FACTORY_JAIPH: process.env.FACTORY_JAIPH ?? "jaiph",
};

function git(cwd, ...args) {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, stdio: "pipe" });
}

function workspace(name, file, text) {
  const dir = mkdtempSync(join(tmpdir(), `factory-sib-${name}-`));
  dirs.push(dir);
  git(dir, "init", "--quiet", "--initial-branch", "main");
  writeFileSync(join(dir, file), text);
  initStubRepository(dir, { check: "true" });
  git(dir, "add", "-A");
  git(dir, "commit", "--quiet", "-m", "init");
  return dir;
}

async function boot(name, root, { token, config, env = {} }) {
  const state = mkdtempSync(join(tmpdir(), `factory-sib-state-${name}-`));
  dirs.push(state);
  const file = join(state, "factory.json");
  writeFileSync(file, JSON.stringify(config));
  const app = await start({ ...process.env, ...settings, ...env, FACTORY_WORKSPACE: root, FACTORY_STATE: state, FACTORY_CONFIG: file, FACTORY_TOKEN: token, FACTORY_PROJECT: name });
  apps.push(app);
  await app.factory.setPaused(true);
  const url = `http://127.0.0.1:${app.config.port}`;
  const call = async (path, body) => {
    const response = await fetch(`${url}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, json: await response.json() };
  };
  return { app, url, call };
}

function unlock(dir) {
  chmodSync(dir, 0o755);
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const st = lstatSync(path);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) unlock(path);
    else chmodSync(path, 0o644);
  }
}

async function waitFor(what, probe, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await new Promise((done) => setTimeout(done, 100));
  }
  assert.fail(`timed out waiting for ${what}`);
}

after(async () => {
  for (const app of apps.reverse()) await app.stop();
  for (const dir of dirs) {
    unlock(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a child reads a declared sibling's landed snapshot, cannot write it, and does not mount an undeclared one", async () => {
  const parentRoot = workspace("parent", "PARENT.md", "parent\n");
  const sibRoot = workspace("sib", "SIBLING.md", "from the sibling\n");
  const otherRoot = workspace("other", "OTHER.md", "not declared\n");
  const readerRoot = workspace("reader", "READER.md", "reader\n");

  const parent = await boot("parent", parentRoot, { token: PARENT, config: { check: "true" } });
  const sib = await boot("sib", sibRoot, { token: SIB, config: { check: "true", parent: { url: parent.url, token_env: "PARENT_FACTORY_TOKEN" } }, env: { PARENT_FACTORY_TOKEN: PARENT } });
  const other = await boot("other", otherRoot, { token: OTHER, config: { check: "true" } });
  assert.equal((await parent.call("/api/settings", { add_child: { id: "sib", url: sib.url, token: SIB } })).status, 200);
  assert.equal((await parent.call("/api/settings", { add_child: { id: "other", url: other.url, token: OTHER } })).status, 200);
  assert.equal((await parent.call("/api/children/sib/status")).status, 404, "the sibling's whole status is not proxied");

  const landed = await waitFor("the sibling's landed snapshot", async () => {
    const result = await parent.call("/api/children/sib/landed");
    return result.status === 200 && result.json.path ? result : null;
  });
  assert.equal(realpathSync(landed.json.path), realpathSync(sib.app.context.landed.dir));
  assert.notEqual(landed.json.path, sib.app.config.cloneDir);
  assert.equal(realpathSync(landed.json.clone), realpathSync(sib.app.config.cloneDir));
  assert.ok(!JSON.stringify(landed.json).includes(SIB));

  const reader = await boot("reader", readerRoot, {
    token: "reader-token-for-siblings",
    config: {
      check: "true",
      parent: { url: parent.url, token_env: "PARENT_FACTORY_TOKEN" },
      context: [{ name: "sib", child: "sib" }, { name: "missing", child: "nosuch" }],
    },
    env: { PARENT_FACTORY_TOKEN: PARENT },
  });

  const status = await waitFor("the sibling snapshot to be mounted and unwritable", async () => {
    await reader.app.context.syncSiblings();
    const result = await reader.call("/api/status");
    if (result.status !== 200 || result.json.last_error) return null;
    const mounted = result.json.context.find((entry) => entry.name === "sib");
    if (!mounted?.seen_at || !mounted.mounted) return null;
    try {
      return (lstatSync(mounted.seen_at).mode & 0o222) ? null : result;
    } catch {
      return null;
    }
  });
  const mounted = status.json.context.find((entry) => entry.name === "sib");
  const missing = status.json.context.find((entry) => entry.name === "missing");
  const seen = realpathSync(mounted.seen_at);
  const sibState = realpathSync(sib.app.config.stateDir);
  assert.equal(seen, realpathSync(join(reader.app.config.contextDir, "sib")));
  assert.ok(seen !== sibState && !seen.startsWith(sibState + sep), "the agent path is not inside the sibling state directory");
  assert.equal(readFileSync(join(seen, "SIBLING.md"), "utf8"), "from the sibling\n");
  assert.equal(existsSync(join(reader.app.config.cloneDir, "SIBLING.md")), false);
  assert.throws(() => writeFileSync(join(seen, "blocked.md"), "x"), (error) => error.code === "EACCES");
  assert.throws(() => execFileSync("git", ["status"], { cwd: seen, stdio: "pipe" }));
  assert.equal(existsSync(join(sib.app.config.cloneDir, ".git", "index.lock")), false);
  assert.equal(existsSync(join(sibRoot, ".git", "index.lock")), false);
  const tokenPath = join(sibState, "token");
  writeFileSync(tokenPath, "sibling-token\n");
  writeFileSync(join(sibState, "ledger", "KEEP.md"), "keep\n");
  for (const name of ["clone", "ledger", "token"]) {
    assert.notEqual(resolve(seen, "..", name), resolve(sibState, name));
    assert.throws(() => writeFileSync(join(seen, "..", name, "PWN.md"), "x"));
  }
  assert.equal(existsSync(join(sib.app.config.cloneDir, "PWN.md")), false);
  assert.equal(existsSync(join(sibState, "ledger", "PWN.md")), false);
  assert.equal(readFileSync(join(sibState, "ledger", "KEEP.md"), "utf8"), "keep\n");
  assert.equal(readFileSync(tokenPath, "utf8"), "sibling-token\n");
  const index = readFileSync(join(reader.app.config.handoffDir, "context.md"), "utf8");
  assert.equal(index.includes(sibState), false);
  assert.equal(index.includes(sib.app.config.cloneDir), false);
  assert.match(missing.error, /no sibling child "nosuch"/);
  assert.equal(status.json.context.some((entry) => entry.child === "other" || entry.name === "other"), false);
  assert.deepEqual(reader.app.config.siblingMounts.map((mount) => realpathSync(mount.path)), [realpathSync(sib.app.context.landed.dir)]);
  assert.ok(!reader.app.config.siblingMounts.some((mount) => realpathSync(mount.path) === realpathSync(other.app.context.landed.dir)));

  writeFileSync(join(sib.app.config.cloneDir, "DIRTY.md"), "half done\n");
  assert.equal(existsSync(join(seen, "DIRTY.md")), false, "the live clone is not what the child reads");

  // A local agent container is seeded with the declared sibling's landed
  // snapshot at /context/sib (workers/seed.mjs), never with its live clone or
  // an undeclared sibling, and mounts none of them.
  const docker = { ...reader.app.config, isolation: "docker", workerImage: "worker:test", workerRuns: "api" };
  const { args } = await new Worker(docker, "agent").dockerCommand();
  assert.deepEqual(args.filter((arg, index) => args[index - 1] === "-v"), [], "nothing is bind-mounted");
  const seeded = contextEntries(docker);
  const sibSeed = seeded.find((entry) => entry.name === "sib");
  assert.ok(sibSeed && realpathSync(sibSeed.dir) === realpathSync(sib.app.context.landed.dir), "the sibling is seeded from its landed snapshot");
  for (const { dir } of seeded) {
    assert.notEqual(realpathSync(dir), realpathSync(sib.app.config.cloneDir), "never the sibling's live clone");
    assert.notEqual(realpathSync(dir), realpathSync(other.app.context.landed.dir), "never an undeclared sibling");
    for (const blocked of [sibState, join(sibState, "ledger"), join(sibState, "token")]) assert.notEqual(realpathSync(dir), realpathSync(blocked));
  }
});
