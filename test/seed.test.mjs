// A local agent container is seeded, not bind-mounted (server/workers/seed.mjs):
// it waits for the factory's files and the clone, which are put in as root
// after `docker run`, and starts its entrypoint only once they are sealed.
// The connector moves new runs to a fresh container when the clone moved.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { DockerConnector } from "../server/workers/connector.mjs";
import { ENTRYPOINT, FACTORY_FILES, READY, SEED_WAIT, seedContainer } from "../server/workers/seed.mjs";

const quick = { pause: async () => {} };

// A small installation with every factory file, and a clone with one file.
function trees() {
  const home = mkdtempSync(join(tmpdir(), "seed-home-"));
  for (const file of FACTORY_FILES) {
    const path = join(home, file);
    if (file === "demo") {
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, "fake-agent"), "#!/bin/sh\n");
    } else {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "x\n");
    }
  }
  const clone = mkdtempSync(join(tmpdir(), "seed-clone-"));
  writeFileSync(join(clone, "README.md"), "hi\n");
  return { home, clone };
}

// A docker stand-in: the container runs; a tar extract drains its stdin.
function docker(calls, answer = () => true) {
  return async (args, input) => {
    calls.push(args);
    if (input) await new Promise((done) => { input.on("end", done); input.resume(); });
    if (args[0] === "inspect") return { ok: true, stdout: "true\n", stderr: "" };
    return { ok: answer(args), stdout: "", stderr: "" };
  };
}

test("the container waits for READY, gives up with a sentence, then runs the seeded entrypoint", () => {
  assert.match(SEED_WAIT, new RegExp(`until \\[ -f ${READY.replaceAll(".", "\\.")} \\]`));
  assert.match(SEED_WAIT, /never put this container's files in/);
  assert.ok(SEED_WAIT.trim().endsWith(`exec ${ENTRYPOINT}`));
  for (const file of ["contract.json", "docker/worker-entrypoint.sh", "demo", "server/workspace/affected-tests.mjs"]) assert.ok(FACTORY_FILES.includes(file), file);
});

test("a command built and never run is never seeded", async () => {
  const calls = [];
  const seeded = await seedContainer(async (args) => { calls.push(args); return { ok: true, stdout: "true", stderr: "" }; }, "c1", { home: "/h", clone: "/c" }, { ...quick, launched: () => false });
  assert.equal(seeded, false);
  assert.deepEqual(calls, [], "no docker call at all");
});

test("the seed fills the factory files and the clone as root, seals them, checks the agent cannot write, and marks READY last", async () => {
  const calls = [];
  const { home, clone } = trees();
  const seeded = await seedContainer(docker(calls), "c1", { home, clone, lastGood: clone, context: [{ name: "web", dir: clone }] }, quick);
  assert.equal(seeded, true);
  const targets = calls.filter((args) => args.includes("tar")).map((args) => args.at(-1));
  assert.deepEqual(targets, ["/inputs/factory", "/repo", "/last-good", "/context/web"]);
  for (const args of calls.filter((args) => args[0] === "exec" && args.includes("tar"))) assert.deepEqual(args.slice(0, 4), ["exec", "-i", "-u", "0"], "extracted as root");
  const guard = calls.findIndex((args) => args[0] === "exec" && args[1] !== "-u" && args[1] !== "-i");
  const ready = calls.findIndex((args) => args.at(-1).includes(READY));
  assert.ok(guard > 0, "the guard runs as the agent user");
  assert.equal(ready, calls.length - 1, "READY is the last thing written");
  assert.ok(guard < ready, "only after the guard passed");
});

test("a seed whose guard finds a writable file never marks the container ready", async () => {
  const calls = [];
  const { home, clone } = trees();
  const isGuard = (args) => args[0] === "exec" && args[1] !== "-u" && args[1] !== "-i";
  await assert.rejects(seedContainer(docker(calls, (args) => !isGuard(args)), "c1", { home, clone }, quick), /writable by the agent user/);
  assert.ok(!calls.some((args) => args.at(-1).includes(READY)));
});

test("a container that stops before it is seeded ends the seed with the reason", async () => {
  const run = async () => ({ ok: true, stdout: "false", stderr: "" });
  await assert.rejects(seedContainer(run, "c1", { home: "/h", clone: "/c" }, { ...quick, gone: () => true }), /stopped before it was seeded/);
});

function ctxWith(agent, head) {
  const refreshed = [];
  const ctx = {
    config: { cloneDir: head === null ? "/nonexistent" : process.cwd() },
    agent,
    activeRuns: () => [{ run_id: "r1", role: "agent" }, { run_id: "h1", role: "host" }],
    refreshAgent: async (running) => { refreshed.push(running); },
    log: () => {},
  };
  return { ctx, refreshed };
}

test("before a run, a container seeded with an older commit is replaced; the runs in flight stay on it", async () => {
  const { execFileSync } = await import("node:child_process");
  const head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const agent = { running: true, remote: false, seeded: "0".repeat(40), config: { workerRuns: "api" } };
  const { ctx, refreshed } = ctxWith(agent, head);
  const connector = new DockerConnector(agent, ctx);
  assert.equal(await connector.beforeRun(), true);
  assert.deepEqual(refreshed, [["r1"]], "the agent runs in flight are handed over, the host's are not");
  agent.seeded = head;
  assert.equal(await connector.beforeRun(), false, "seeded at HEAD: nothing to do");
  assert.equal(refreshed.length, 1);
});

test("a sync's fetched commit the seeded copy lacks moves the sync to a fresh container; one HEAD holds does not", async () => {
  const { execFileSync } = await import("node:child_process");
  const clone = mkdtempSync(join(tmpdir(), "seed-sync-"));
  const git = (...args) => execFileSync("git", ["-C", clone, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8" }).trim();
  git("init", "--quiet", "--initial-branch", "main");
  git("commit", "--quiet", "--allow-empty", "-m", "base");
  const base = git("rev-parse", "HEAD");
  git("commit", "--quiet", "--allow-empty", "-m", "landed by the factory");
  const head = git("rev-parse", "HEAD");
  // Your branch moved on from base, apart from the factory's commit.
  git("checkout", "--quiet", "-b", "yours", base);
  git("commit", "--quiet", "--allow-empty", "-m", "your commit");
  const yours = git("rev-parse", "HEAD");
  git("checkout", "--quiet", "main");
  git("branch", "--quiet", "-D", "yours");

  const agent = { running: true, remote: false, seeded: head, config: { workerRuns: "api" } };
  const { ctx, refreshed } = ctxWith(agent, head);
  ctx.config.cloneDir = clone;
  const connector = new DockerConnector(agent, ctx);
  assert.equal(await connector.beforeRun(), false, "seeded at HEAD, nothing fetched: kept");

  git("update-ref", "refs/factory/upstream", base);
  assert.equal(await connector.beforeRun(), false, "a fetched commit already in HEAD's history: kept");

  git("update-ref", "refs/factory/upstream", yours);
  assert.equal(await connector.beforeRun(), true, "the copy predates your fetched commit: replaced");
  assert.deepEqual(refreshed, [["r1"]]);

  agent.seeded = `${head}^${yours}`;
  assert.equal(await connector.beforeRun(), false, "seeded after the fetch: kept");
});

test("a container with no seeded commit mounts the clone, and is never replaced for it", async () => {
  const agent = { running: true, remote: false, seeded: "", config: { workerRuns: "api" } };
  const { ctx, refreshed } = ctxWith(agent, "x");
  assert.equal(await new DockerConnector(agent, ctx).beforeRun(), false);
  agent.seeded = undefined;
  assert.equal(await new DockerConnector(agent, ctx).refresh(), false);
  assert.deepEqual(refreshed, []);
});

test("a related repository whose name is not a plain one is refused before anything is seeded under it", async () => {
  const calls = [];
  const { home, clone } = trees();
  await assert.rejects(seedContainer(docker(calls), "c1", { home, clone, context: [{ name: "../etc", dir: clone }] }, quick), /not a related repository name/);
  assert.ok(!calls.some((args) => args.some((arg) => String(arg).includes("/context/../"))));
  assert.ok(!calls.some((args) => args.at(-1).includes(READY)), "never marked ready");
});

test("the audit's digest is built on the host and handed off with the handoff files", async () => {
  const { handOffAuditDigest } = await import("../server/factory/improvement-digest.mjs");
  const root = mkdtempSync(join(tmpdir(), "audit-handoff-"));
  const config = { runsDir: join(root, "runs"), archiveDir: join(root, "archive"), handoffDir: join(root, "handoff") };
  const digest = await handOffAuditDigest(config, join(root, "ledger"), "");
  const { readFileSync } = await import("node:fs");
  const written = JSON.parse(readFileSync(join(root, "handoff", "audit", "digest.json"), "utf8"));
  assert.deepEqual(written, digest);
  assert.equal(digest.days ?? digest.window_days ?? 7, 7, "an empty window is 7 days");
});

test("an audit on the host gets its digest from the store too, beside the clone, as a ledger in a database has no files", async () => {
  const { runSchedule } = await import("../server/factory/schedules.mjs");
  const { readFileSync } = await import("node:fs");
  const root = mkdtempSync(join(tmpdir(), "audit-host-"));
  const config = { runsDir: join(root, "runs"), archiveDir: join(root, "archive"), handoffDir: join(root, "handoff") };
  const at = new Date().toISOString();
  const store = {
    state: { active: [] },
    logRows: async (name) => (name === "history" ? [{ at, issue: "I-1", from: "building", to: "done", by: "factory", note: "" }] : []),
    listIssues: () => [{ id: "I-1", title: "Fix the retry test", state: "done", thread: [] }],
  };
  const dispatched = [];
  const factory = { config, store, defParams: { improvement_audit: ["budget", "window"] }, workers: { host: {} }, dispatch: async (...args) => dispatched.push(args) };
  await runSchedule(factory, { id: "audit", def: "improvement_audit", worker: "host", args: { budget: "3" } }, "human");
  const digest = JSON.parse(readFileSync(join(root, "handoff", "audit", "digest.json"), "utf8"));
  assert.match(JSON.stringify(digest), /I-1/);
  assert.equal(dispatched[0][4], "host");
  const flow = readFileSync(new URL("../flows/schedules/improvement_audit.jh", import.meta.url), "utf8");
  assert.match(flow, /"\$\{JAIPH_WORKSPACE:-\/nonexistent\}\/\.\.\/handoff\/audit\/digest\.json"/, "the host's script reads it beside the clone");
});
