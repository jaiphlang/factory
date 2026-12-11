// The worker image: what a valid reference is, and which source wins;
// the schedules factory.json declares; the limit on checks at once; and
// how long runs are kept.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { DEFAULT_WORKER_IMAGE, applyBehaviour, legacyNotes, loadBehaviour, loadConfig, resolveMaxAgents, resolveWorkerImage, savedWorkerImage, validateRetention, validateWorkerImage } from "./config.mjs";

test("ship_env is a list of variable names and defaults to none", () => {
  const workspace = mkdtempSync(join(tmpdir(), "factory-config-"));
  try {
    const config = loadConfig({ FACTORY_WORKSPACE: workspace, DEPLOY_TOKEN: "ship-secret-9f3a2c1b" });
    assert.throws(() => applyBehaviour(config, { ship_env: "DEPLOY_TOKEN" }), /ship_env must be a list of environment variable names/);
    assert.throws(() => applyBehaviour(config, { ship_env: ["bad-name"] }), /ship_env must be a list of environment variable names/);
    assert.throws(() => applyBehaviour(config, { ship_env: ["DEPLOY_TOKEN", "DEPLOY_TOKEN"] }), /ship_env names must be unique/);
    const loaded = applyBehaviour(config, { ship_env: ["DEPLOY_TOKEN", "UNSET_NAME"] });
    assert.deepEqual(loaded.shipEnv, ["DEPLOY_TOKEN", "UNSET_NAME"]);
    assert.deepEqual(loaded.shipSecrets, ["ship-secret-9f3a2c1b"]);
    assert.deepEqual(applyBehaviour(config, {}).shipEnv, []);
    assert.deepEqual(config.shipSecrets, []);
    assert.equal(existsSync(join(config.stateDir, "ship-env-names")), false, "checking a draft does not publish the names");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("loading factory.json records ship_env names for the load check", () => {
  const workspace = mkdtempSync(join(tmpdir(), "factory-ship-names-"));
  try {
    const config = loadConfig({ FACTORY_WORKSPACE: workspace, DEPLOY_TOKEN: "s3cr" });
    mkdirSync(join(config.cloneDir, ".jaiph", "factory"), { recursive: true });
    writeFileSync(join(config.cloneDir, ".jaiph", "factory", "factory.json"), JSON.stringify({ ship_env: ["DEPLOY_TOKEN", "CURSOR_API_KEY"] }));
    loadBehaviour(config);
    const file = join(config.stateDir, "ship-env-names");
    assert.equal(readFileSync(file, "utf8"), "DEPLOY_TOKEN\nCURSOR_API_KEY\n");
    assert.equal(readFileSync(file, "utf8").includes("s3cr"), false);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(config.shipSecrets, ["s3cr"]);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("a worker image is one reference: name, registry, port, tag or digest", () => {
  for (const image of [
    "worker",
    "jaiph-factory/worker:latest",
    "registry.example:5000/team/worker:1.2.3",
    "ghcr.io/acme/worker@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    "Example_Org/worker:Tag-1",
  ]) {
    assert.equal(validateWorkerImage(image), image);
  }
});

test("a worker image with whitespace, shell characters or a leading dash is refused", () => {
  for (const image of [
    "", " ", " worker", "worker ", "my worker", "worker\nother", "worker\t",
    "worker;rm -rf /", "worker&&x", "worker|x", "$(id)", "`id`", "worker$HOME", "a>b", "a<b", "a'b", "a\"b", "a\\b", "a*", "a?", "a!b", "(a)", "a{b}", "a#b", "a~b",
    "-v", "--privileged", "/worker", ".worker", ":tag", "x".repeat(256),
    null, undefined, 5, true, ["worker"], { image: "worker" },
  ]) {
    assert.throws(() => validateWorkerImage(image), /worker_image must be one image reference/, `accepted ${JSON.stringify(image)}`);
  }
});

test("the saved setting wins over FACTORY_WORKER_IMAGE, which wins over the default", () => {
  assert.equal(resolveWorkerImage("saved/worker:1", { FACTORY_WORKER_IMAGE: "env/worker:1" }), "saved/worker:1");
  assert.equal(resolveWorkerImage("", { FACTORY_WORKER_IMAGE: "env/worker:1" }), "env/worker:1");
  assert.equal(resolveWorkerImage("", {}), DEFAULT_WORKER_IMAGE);
  assert.equal(resolveWorkerImage("", { FACTORY_WORKER_IMAGE: "" }), DEFAULT_WORKER_IMAGE, "an empty variable counts as unset");
  assert.equal(DEFAULT_WORKER_IMAGE, "jaiph-factory/worker:latest");
});

test("factory.json's worker_image is read, validated, and absent or empty means none", () => {
  const workspace = mkdtempSync(join(tmpdir(), "factory-config-"));
  try {
    const config = loadConfig({ FACTORY_WORKSPACE: workspace, FACTORY_WORKER_IMAGE: "env/worker:1" });
    assert.equal(config.workerImage, "env/worker:1", "before factory.json is read, the environment applies");
    assert.equal(applyBehaviour(config, { worker_image: "saved/worker:2" }).workerImageSetting, "saved/worker:2");
    assert.equal(applyBehaviour(config, {}).workerImageSetting, "");
    assert.equal(applyBehaviour(config, { worker_image: "" }).workerImageSetting, "");
    assert.throws(() => applyBehaviour(config, { worker_image: "bad image" }), /worker_image must be one image reference/);
    assert.equal(config.workerImage, "env/worker:1", "reading factory.json never changes the running image");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("max_agents sets the agent slots, 4 by default; FACTORY_MAX_CONCURRENT overrides it", () => {
  const workspace = mkdtempSync(join(tmpdir(), "factory-config-"));
  try {
    const config = loadConfig({ FACTORY_WORKSPACE: workspace });
    assert.equal(applyBehaviour(config, {}).policy.max_agents, 4);
    assert.deepEqual(resolveMaxAgents(config.policy, {}), { max: 4, fromEnv: false });
    const policy = applyBehaviour(config, { policy: { max_agents: 6 } }).policy;
    assert.deepEqual(resolveMaxAgents(policy, {}), { max: 6, fromEnv: false });
    assert.deepEqual(resolveMaxAgents(policy, { FACTORY_MAX_CONCURRENT: "3" }), { max: 3, fromEnv: true });
    assert.deepEqual(resolveMaxAgents(policy, { FACTORY_MAX_CONCURRENT: "" }), { max: 6, fromEnv: false }, "an empty variable counts as unset");
    assert.throws(() => resolveMaxAgents(policy, { FACTORY_MAX_CONCURRENT: "many" }), /FACTORY_MAX_CONCURRENT must be a positive integer/);
    assert.throws(() => applyBehaviour(config, { policy: { max_agents: 0 } }), /policy.max_agents must be a positive integer/);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("an old build_floor_percent is accepted, ignored, and noted once at start", () => {
  const workspace = mkdtempSync(join(tmpdir(), "factory-config-"));
  try {
    const config = applyBehaviour(loadConfig({ FACTORY_WORKSPACE: workspace }), { policy: { build_floor_percent: 50 } });
    assert.equal("build_floor_percent" in config.policy, false);
    assert.deepEqual(legacyNotes(config), ["factory.json sets policy.build_floor_percent, which is ignored now: every agent slot is shared (max_agents, docs/capacity.md)"]);
    assert.deepEqual(legacyNotes(applyBehaviour(config, {})), [], "a file without it gets no note");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("a factory.json that still sets auto_update or max_drift_minutes loads, and the keys are ignored", () => {
  const workspace = mkdtempSync(join(tmpdir(), "factory-config-"));
  try {
    for (const policy of [{ auto_update: true }, { auto_update: "yes" }, { max_drift_minutes: 120 }]) {
      const config = applyBehaviour(loadConfig({ FACTORY_WORKSPACE: workspace }), { policy });
      assert.equal("auto_update" in config.policy, false);
      assert.equal("max_drift_minutes" in config.policy, false);
    }
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("automatic updates are on only for the top-level key auto_update: \"patch\"", () => {
  const workspace = mkdtempSync(join(tmpdir(), "factory-config-"));
  try {
    const read = (raw) => applyBehaviour(loadConfig({ FACTORY_WORKSPACE: workspace }), raw).autoUpdate;
    assert.equal(read({ auto_update: "patch" }), true);
    for (const raw of [{}, { auto_update: true }, { auto_update: "minor" }, { auto_update: "Patch" }, { policy: { auto_update: true } }, { policy: { auto_update: "patch" } }]) {
      assert.equal(read(raw), false, JSON.stringify(raw));
    }
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("the launcher reads the setting from the clone, else the repository, else FACTORY_CONFIG when set", () => {
  const workspace = mkdtempSync(join(tmpdir(), "factory-config-"));
  const write = (dir, value) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "factory.json"), JSON.stringify(value));
  };
  try {
    const env = { FACTORY_WORKSPACE: workspace };
    assert.equal(savedWorkerImage(env), "", "no file: no setting");
    write(join(workspace, ".jaiph", "factory"), { worker_image: "repo/worker:1" });
    assert.equal(savedWorkerImage(env), "repo/worker:1", "before the clone exists, the repository's file");
    write(join(workspace, ".jaiph", "factory", "state", "clone", ".jaiph", "factory"), { worker_image: "clone/worker:1" });
    assert.equal(savedWorkerImage(env), "clone/worker:1", "the clone's file, which Settings writes");
    write(join(workspace, "other"), { worker_image: "explicit/worker:1" });
    assert.equal(savedWorkerImage({ ...env, FACTORY_CONFIG: join(workspace, "other", "factory.json") }), "explicit/worker:1");
    write(join(workspace, ".jaiph", "factory", "state", "clone", ".jaiph", "factory"), { worker_image: "bad image" });
    assert.equal(savedWorkerImage(env), "", "an invalid value is left for the start to report");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

const config = () => ({ cloneDir: "/clone", workspace: "/repo", env: {}, policy: {} });
const load = (schedules) => applyBehaviour(config(), { schedules }).schedules;

test("the shipped and this repository's factory.json load their schedules unchanged", () => {
  for (const url of ["../../factory.config.json", "../../.jaiph/factory/factory.json"]) {
    const raw = JSON.parse(readFileSync(new URL(url, import.meta.url), "utf8"));
    const schedules = applyBehaviour(config(), raw).schedules;
    assert.equal(schedules.length, raw.schedules.length);
    for (const [index, schedule] of schedules.entries()) {
      const { id, def, cron, args = {}, title = id, enabled = true, worker, env } = raw.schedules[index];
      assert.deepEqual(schedule, { id, title, def, args, ...(worker ? { worker } : {}), ...(env ? { env } : {}), cron, enabled });
    }
  }
});

test("a schedule runs a def, on the agent worker unless it names the host", () => {
  assert.deepEqual(load([{ id: "docs", cron: "0 1 * * *", def: "docs_parity", args: { docs_paths: "docs" } }]),
    [{ id: "docs", title: "docs", def: "docs_parity", args: { docs_paths: "docs" }, cron: "0 1 * * *", enabled: true }]);
  assert.deepEqual(load([{ id: "gh", cron: "0 1 * * *", def: "import_issues", worker: "host" }]),
    [{ id: "gh", title: "gh", def: "import_issues", args: {}, worker: "host", cron: "0 1 * * *", enabled: true }]);
  assert.deepEqual(load([{ id: "a", cron: "0 1 * * *", def: "code_health", worker: "agent" }])[0].worker, undefined, "agent is the default and is not kept");
  assert.throws(() => load([{ id: "x", cron: "0 1 * * *", def: "code_health", worker: "elsewhere" }]), /worker must be "agent" or "host"/);
  assert.throws(() => load([{ id: "x", cron: "0 1 * * *" }]), /needs def/);
  assert.throws(() => load([{ id: "x", cron: "0 1 * * *", def: ["code_health"] }]), /def must be the name/);
  assert.throws(() => load([{ id: "x", cron: "0 1 * * *", def: "code_health", args: [] }]), /args must be an object/);
});

test("a schedule may name an IANA time zone; an unknown one is refused", () => {
  const base = { id: "tz", cron: "0 1 * * *", def: "code_health" };
  assert.equal(load([{ ...base, timezone: "Europe/Warsaw" }])[0].timezone, "Europe/Warsaw");
  assert.equal("timezone" in load([base])[0], false, "no zone is the server's local time");
  assert.throws(() => load([{ ...base, timezone: "Mars/Olympus" }]), /schedule "tz" timezone: unknown time zone "Mars\/Olympus"/);
  assert.throws(() => load([{ ...base, timezone: "" }]), /schedule "tz" timezone: time zone must be a name/);
});

test("a host schedule may list env names; any other schedule, a bad or a reserved name is refused", () => {
  const host = { id: "gh", cron: "0 1 * * *", def: "import_github_issues", worker: "host" };
  assert.deepEqual(load([{ ...host, env: ["GITHUB_TOKEN", "FACTORY_GITHUB_API"] }])[0].env, ["GITHUB_TOKEN", "FACTORY_GITHUB_API"]);
  assert.equal("env" in load([{ ...host, env: [] }])[0], false);
  assert.throws(() => load([{ ...host, worker: undefined, env: ["GITHUB_TOKEN"] }]), /schedule "gh" lists env, which only a "worker": "host" schedule may/);
  assert.throws(() => load([{ ...host, worker: "agent", env: ["GITHUB_TOKEN"] }]), /only a "worker": "host" schedule may/);
  assert.throws(() => load([{ ...host, env: "GITHUB_TOKEN" }]), /schedule "gh" env must be a list of environment variable names/);
  assert.throws(() => load([{ ...host, env: ["bad-name"] }]), /must be a list of environment variable names/);
  assert.throws(() => load([{ ...host, env: ["A", "A"] }]), /names must be unique/);
  for (const name of ["PATH", "NODE_OPTIONS", "LD_PRELOAD", "JAIPH_RUNS_DIR", "FACTORY_API"]) {
    assert.throws(() => load([{ ...host, env: [name] }]), new RegExp(`cannot list ${name}`));
  }
});

test("a schedule's cron is checked field by field and its id is unique", () => {
  assert.throws(() => load([{ id: "x", cron: "* * * *", def: "code_health" }]), /schedule "x" cron: cron expression needs 5 fields/);
  assert.throws(() => load([{ id: "x", cron: "0 24 * * *", def: "code_health" }]), /hour field out of range/);
  assert.throws(() => load([{ id: "x", cron: "0 1 * * *", def: "code_health" }, { id: "x", cron: "0 2 * * *", def: "code_health" }]), /schedule ids must be unique/);
  assert.throws(() => applyBehaviour(config(), { schedules: {} }), /schedules must be a list/);
});

test("build_check and policy.max_parallel_checks load with a note, never an error", () => {
  const old = applyBehaviour(config(), { build_check: "full", policy: { max_parallel_checks: 3 } });
  assert.equal("max_parallel_checks" in old.policy, false);
  assert.equal("build_check" in old, false);
  assert.deepEqual(legacyNotes(old), [
    "factory.json sets build_check and policy.max_parallel_checks, which are ignored now: Build runs the affected tests and Integrate runs the full check (docs/configuration.md)",
  ]);
  const odd = applyBehaviour(config(), { build_check: "sometimes", policy: { max_parallel_checks: 0 } });
  assert.equal(legacyNotes(odd).length, 1, "whatever the old value was");
  assert.deepEqual(legacyNotes(applyBehaviour(config(), { policy: { max_parallel_checks: 1 } })), [
    "factory.json sets policy.max_parallel_checks, which is ignored now: Build runs the affected tests and Integrate runs the full check (docs/configuration.md)",
  ]);
  assert.deepEqual(legacyNotes(applyBehaviour(config(), {})), []);
});

test("an old policy name is read as the new one, once, and the new name wins when both are set", () => {
  const old = applyBehaviour(config(), { policy: { auto_merge: "off", auto_merge_max_lines: 40, merge_batch: 2 } });
  assert.equal(old.policy.auto_land, "off");
  assert.equal(old.policy.auto_land_max_lines, 40);
  assert.equal(old.policy.check_batch, 2);
  assert.equal("auto_merge" in old.policy, false);
  assert.equal("merge_batch" in old.policy, false);
  assert.deepEqual(legacyNotes(old), [
    "factory.json sets policy.auto_merge, read as policy.auto_land; policy.auto_merge_max_lines, read as policy.auto_land_max_lines; policy.merge_batch, read as policy.check_batch; still read this release",
  ]);
  assert.deepEqual(legacyNotes(old), legacyNotes(old), "the note is one line, not one per look");
  const both = applyBehaviour(config(), {
    policy: { auto_merge: "off", auto_land: "low", auto_merge_max_lines: 40, auto_land_max_lines: 80, merge_batch: 2, check_batch: 3 },
  });
  assert.equal(both.policy.auto_land, "low");
  assert.equal(both.policy.auto_land_max_lines, 80);
  assert.equal(both.policy.check_batch, 3);
  assert.deepEqual(legacyNotes(both), []);
  assert.throws(() => applyBehaviour(config(), { policy: { auto_merge: "always" } }), /policy\.auto_land must be one of/);
});

test("check_batch is five by default, 1 turns batching off, and factory.json may only set a positive integer", () => {
  assert.equal(applyBehaviour(config(), {}).policy.check_batch, 5);
  assert.equal(applyBehaviour(config(), { policy: { check_batch: 1 } }).policy.check_batch, 1);
  for (const bad of [0, -1, 2.5, "5", null, true]) {
    assert.throws(() => applyBehaviour(config(), { policy: { check_batch: bad } }), /policy\.check_batch must be a positive integer/);
  }
});

test("run retention: 14 days by default, no cap, never deleting unless asked", () => {
  const workspace = mkdtempSync(join(tmpdir(), "factory-retention-"));
  const config = loadConfig({ FACTORY_WORKSPACE: workspace });
  assert.deepEqual(config.retention, { days: 14, maxBytes: null, allowDelete: false });
  assert.equal(config.archiveDir, join(workspace, ".jaiph", "factory", "state", "archive"));
  assert.deepEqual(applyBehaviour(config, {}).retention, { days: 14, maxBytes: null, allowDelete: false });
  assert.deepEqual(applyBehaviour(config, { run_retention_days: 30, run_archive_max_gb: 2 }).retention, { days: 30, maxBytes: 2 * 1024 ** 3, allowDelete: false }, "a cap alone deletes nothing");
  assert.equal(validateRetention({ run_archive_max_gb: 1, run_archive_delete: true }).allowDelete, true);
  for (const [raw, message] of [
    [{ run_retention_days: 0 }, /run_retention_days must be a positive integer/],
    [{ run_retention_days: "14" }, /run_retention_days/],
    [{ run_archive_max_gb: 0 }, /run_archive_max_gb must be a positive number/],
    [{ run_archive_max_gb: "3" }, /run_archive_max_gb/],
    [{ run_archive_delete: "yes" }, /run_archive_delete must be true or false/],
  ]) assert.throws(() => validateRetention(raw), message);
  rmSync(workspace, { recursive: true, force: true });
});
