// Saving to this machine writes state/local.json and does not commit.
// Saving to the repository writes factory.json only, then the overlay applies again.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { applyBehaviour, loadBehaviour, loadConfig, resolveMaxAgents } from "../workspace/config.mjs";
import { localStatus, resetLocal, settingsSaved, updateSettings, writeSettings } from "./settings.mjs";

const FILE = ".jaiph/factory/factory.json";

function git(cwd, args) {
  return execFileSync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", ...args], { cwd, encoding: "utf8" });
}

function message(run) {
  try {
    run();
    return "";
  } catch (error) {
    return error.message;
  }
}

function open(raw, env = {}) {
  const workspace = env.FACTORY_WORKSPACE ?? mkdtempSync(join(tmpdir(), "factory-local-save-"));
  const config = loadConfig({ FACTORY_WORKSPACE: workspace, ...env });
  const dir = join(config.cloneDir, ".jaiph", "factory");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "factory.json"), `${JSON.stringify(raw, null, 2)}\n`);
  git(config.cloneDir, ["init", "-q"]);
  git(config.cloneDir, ["add", FILE]);
  git(config.cloneDir, ["commit", "-qm", "init"]);
  loadBehaviour(config);
  const slots = resolveMaxAgents(config.policy, config.env);
  config.maxConcurrent = slots.max;
  config.maxAgentsFromEnv = slots.fromEnv;
  const factory = {
    config,
    store: { state: {}, secretValues: [], saveState() {}, logDispatch() {} },
    log() {},
    saveFiles: async () => { throw new Error("a machine save must not commit"); },
  };
  factory.writeSettings = (change, messageText, check) => writeSettings(factory, change, messageText, check);
  return { workspace, factory, head: () => git(config.cloneDir, ["rev-parse", "HEAD"]).trim() };
}

const repo = {
  policy: { max_agents: 4, risk_threshold: 3, auto_merge: "off", sensitive_paths: ["deploy/"] },
};

test("saving for this machine leaves the clone with no new commit, and reset restores the repository", async () => {
  const { workspace, factory, head } = open(repo);
  try {
    const before = head();
    await updateSettings(factory, { where: "machine", policy: { max_agents: 9, risk_threshold: 8 } });
    assert.equal(head(), before);
    assert.equal(git(factory.config.cloneDir, ["status", "--porcelain"]), "");
    assert.equal(JSON.parse(readFileSync(factory.config.configFile, "utf8")).policy.max_agents, 4);
    assert.equal(factory.config.policy.max_agents, 9);
    assert.equal(factory.config.maxConcurrent, 9);
    assert.deepEqual(localStatus(factory).overrides, ["policy.max_agents", "policy.risk_threshold"]);
    assert.deepEqual(localStatus(factory).loose, ["highest risk accepted without you"]);
    await resetLocal(factory, "policy.max_agents");
    assert.equal(factory.config.policy.max_agents, 4);
    assert.equal(factory.config.maxConcurrent, 4);
    assert.equal(factory.config.policy.risk_threshold, 8);
    assert.equal(head(), before);
    await resetLocal(factory, "policy.risk_threshold");
    assert.equal(factory.config.policy.risk_threshold, 3);
    assert.deepEqual(localStatus(factory).overrides, []);
    assert.equal(factory.config.maxConcurrent, 4);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("a bad local value is refused with the factory.json message and is not written", async () => {
  const { workspace, factory } = open(repo);
  try {
    const config = loadConfig({ FACTORY_WORKSPACE: workspace });
    const expected = message(() => applyBehaviour(config, { policy: { max_agents: 0 } }));
    await assert.rejects(async () => updateSettings(factory, { where: "machine", policy: { max_agents: 0 } }), { message: expected });
    assert.equal(factory.config.policy.max_agents, 4);
    assert.deepEqual(localStatus(factory).overrides, []);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("a repository save does not copy a local value into factory.json", async () => {
  const { workspace, factory } = open(repo);
  try {
    await updateSettings(factory, { where: "machine", policy: { max_agents: 9 } });
    let committed = "";
    factory.saveFiles = async (files) => {
      committed = files[0].content;
      writeFileSync(factory.config.configFile, committed);
      return { run_id: "save-1" };
    };
    const slots = factory.config.maxConcurrent;
    await updateSettings(factory, { policy: { risk_threshold: 2 } });
    const written = JSON.parse(committed);
    assert.equal(written.policy.max_agents, 4);
    assert.equal(written.policy.risk_threshold, 2);
    assert.equal(JSON.parse(readFileSync(factory.config.localFile, "utf8")).policy.max_agents, 9);
    await settingsSaved(factory, { run_id: "save-1", files: [FILE] }, true);
    assert.equal(factory.config.policy.max_agents, 9);
    assert.equal(factory.config.policy.risk_threshold, 2);
    assert.equal(factory.config.maxConcurrent, slots, "a repository save still waits for a restart");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("FACTORY_CONFIG refuses a repository save and still accepts a machine save", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "factory-local-ext-"));
  const external = join(workspace, "external.json");
  try {
    writeFileSync(external, `${JSON.stringify(repo)}\n`);
    const { factory } = open(repo, { FACTORY_WORKSPACE: workspace, FACTORY_STATE: join(workspace, "state"), FACTORY_CONFIG: external });
    assert.equal(factory.config.settingsWritable, false);
    await assert.rejects(
      () => updateSettings(factory, { policy: { max_agents: 2 } }),
      /settings come from .*external\.json; edit that file and restart/,
    );
    await updateSettings(factory, { where: "machine", policy: { max_agents: 2 } });
    assert.equal(factory.config.policy.max_agents, 2);
    assert.equal(factory.config.maxConcurrent, 2);
    assert.equal(JSON.parse(readFileSync(external, "utf8")).policy.max_agents, 4);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});
