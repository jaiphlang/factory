// state/local.json: a partial factory.json laid over the repository file.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { POLICY_KEYS, applyBehaviour, loadBehaviour, loadConfig, savedWorkerImage } from "./config.mjs";
import { assertKnown, looseLanding, mergeFactory, overlayKeys, readLocal, writeLocalFile } from "./local.mjs";

const policy = {
  min_safety: 8, auto_merge: "off", auto_merge_max_lines: 200,
  sensitive_paths: ["deploy/"], min_confidence: 7, min_quality: 6, max_agents: 4,
};

function message(run) {
  try {
    run();
    return "";
  } catch (error) {
    return error.message;
  }
}

test("policy keys replace one by one and lists replace", () => {
  const merged = mergeFactory(
    { policy, schedules: [{ id: "a" }, { id: "b" }], check: "npm test" },
    { policy: { max_agents: 9 }, schedules: [{ id: "c" }] },
  );
  assert.equal(merged.policy.max_agents, 9);
  assert.equal(merged.policy.min_safety, 8);
  assert.deepEqual(merged.schedules, [{ id: "c" }]);
  assert.equal(merged.check, "npm test");
  assert.equal(mergeFactory(policy, null).min_safety, 8);
});

test("a missing file is no overlay, and a file that is not JSON is one sentence", () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-local-"));
  const path = join(dir, "local.json");
  try {
    assert.equal(readLocal(path), null);
    writeFileSync(path, "not json");
    const text = message(() => readLocal(path));
    assert.match(text, /^state\/local\.json cannot be read: \S/);
    assert.equal(text.includes("\n"), false);
    writeFileSync(path, "[1]");
    assert.equal(message(() => readLocal(path)), "state/local.json must be a JSON object.");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unknown keys and bad values use the factory.json messages", () => {
  const workspace = mkdtempSync(join(tmpdir(), "factory-local-msg-"));
  try {
    const config = loadConfig({ FACTORY_WORKSPACE: workspace });
    const keys = POLICY_KEYS();
    assert.equal(message(() => assertKnown({ extra: 1 }, keys)), message(() => applyBehaviour(config, { extra: 1 })));
    assert.equal(
      message(() => assertKnown({ policy: { nope: 1 } }, keys)),
      message(() => applyBehaviour(config, { policy: { nope: 1 } })),
    );
    assert.equal(message(() => assertKnown({ policy: { build_floor_percent: 50 } }, keys)), "");
    const bad = { policy: { max_agents: 0 } };
    assert.equal(message(() => applyBehaviour({ ...config }, bad)), "policy.max_agents must be a positive integer");
    mkdirSync(join(config.cloneDir, ".jaiph", "factory"), { recursive: true });
    writeFileSync(join(config.cloneDir, ".jaiph", "factory", "factory.json"), "{}\n");
    writeFileSync(join(config.stateDir, "local.json"), `${JSON.stringify(bad)}\n`);
    assert.equal(message(() => loadBehaviour(config)), "policy.max_agents must be a positive integer");
    const token = { children: [{ id: "west", url: "http://127.0.0.1:9", token: "sekret" }] };
    writeFileSync(join(config.stateDir, "local.json"), `${JSON.stringify(token)}\n`);
    assert.equal(message(() => loadBehaviour(config)), message(() => applyBehaviour({ ...config }, token)));
    assert.match(message(() => loadBehaviour(config)), /cannot store its token in factory\.json/);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("a local override wins, and a missing path loosens landing", () => {
  const workspace = mkdtempSync(join(tmpdir(), "factory-local-win-"));
  try {
    const config = loadConfig({ FACTORY_WORKSPACE: workspace });
    mkdirSync(join(config.cloneDir, ".jaiph", "factory"), { recursive: true });
    writeFileSync(join(config.cloneDir, ".jaiph", "factory", "factory.json"), `${JSON.stringify({ policy })}\n`);
    loadBehaviour(config);
    assert.equal(config.policy.max_agents, 4);
    assert.deepEqual(overlayKeys(config.localOverlay), []);
    writeFileSync(join(config.stateDir, "local.json"), `${JSON.stringify({
      policy: { max_agents: 9, min_safety: 3, auto_merge: "low", sensitive_paths: [], min_confidence: 5 },
      worker_image: "machine/worker:2",
    })}\n`);
    loadBehaviour(config);
    assert.equal(config.policy.max_agents, 9);
    assert.equal(config.policy.min_safety, 3);
    assert.equal(config.repoPolicy.max_agents, 4);
    assert.equal(config.repoPolicy.min_safety, 8);
    assert.equal(config.workerImageSetting, "machine/worker:2");
    assert.deepEqual(overlayKeys(config.localOverlay), [
      "policy.max_agents", "policy.min_safety", "policy.auto_merge", "policy.sensitive_paths", "policy.min_confidence", "worker_image",
    ]);
    assert.deepEqual(looseLanding(config.repoPolicy, config.policy), [
      "lowest safety accepted without you", "landing without you", "sensitive paths", "lowest confidence",
    ]);
    const gates = { min_safety: 8, auto_merge: "low", auto_merge_max_lines: 200, sensitive_paths: ["deploy/"], min_confidence: 7, min_quality: 6 };
    assert.deepEqual(looseLanding(gates, { ...gates, auto_merge: "off", auto_merge_max_lines: 400, rebuild_below_quality: 1 }), ["largest patch landed without you"]);
    assert.deepEqual(looseLanding(gates, { ...gates, min_quality: 4 }), ["lowest quality"]);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("the next start reads this machine's worker image", () => {
  const workspace = mkdtempSync(join(tmpdir(), "factory-local-image-"));
  try {
    const env = { FACTORY_WORKSPACE: workspace };
    const config = loadConfig(env);
    mkdirSync(join(config.cloneDir, ".jaiph", "factory"), { recursive: true });
    writeFileSync(join(config.cloneDir, ".jaiph", "factory", "factory.json"), JSON.stringify({ worker_image: "repo/worker:1" }));
    assert.equal(savedWorkerImage(env), "repo/worker:1");
    writeFileSync(join(config.stateDir, "local.json"), JSON.stringify({ worker_image: "machine/worker:2" }));
    assert.equal(savedWorkerImage(env), "machine/worker:2");
    writeFileSync(join(config.stateDir, "local.json"), "{");
    assert.equal(savedWorkerImage(env), "");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("an empty overlay removes the file, and the state directory ignores local.json", () => {
  const root = mkdtempSync(join(tmpdir(), "factory-local-git-"));
  try {
    const path = join(root, ".jaiph", "factory", "state", "local.json");
    writeLocalFile(path, { policy: { max_agents: 9 } });
    assert.equal(existsSync(path), true);
    writeLocalFile(path, {});
    assert.equal(existsSync(path), false);
    execFileSync("git", ["init", "-q"], { cwd: root });
    mkdirSync(join(root, ".jaiph", "factory", "state"), { recursive: true });
    writeFileSync(join(root, ".gitignore"), ".jaiph/factory/state/\n");
    writeFileSync(join(root, ".jaiph", "factory", "state", ".gitignore"), "*\n");
    writeFileSync(path, "{}\n");
    const ignored = execFileSync("git", ["check-ignore", ".jaiph/factory/state/local.json"], { cwd: root, encoding: "utf8" });
    assert.match(ignored, /local\.json/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an overlay that still says risk_threshold overrides the repository's min_safety", () => {
  const merged = mergeFactory({ policy: { min_safety: 8, max_agents: 4 } }, { policy: { risk_threshold: 6 } });
  assert.equal(merged.policy.min_safety, undefined);
  assert.equal(merged.policy.risk_threshold, 6);
  assert.equal(merged.policy.max_agents, 4);
});
