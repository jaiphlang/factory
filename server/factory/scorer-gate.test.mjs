// The score minimums come from the scorer files in the clone: a policy value
// can only raise them, a file the gate cannot use leaves the policy value,
// and Settings writes passingScore into the file (docs/scores.md).

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { Store } from "../ledger/index.mjs";
import { loadBehaviour, loadConfig, scorerPath } from "../workspace/index.mjs";
import { policyGate } from "./parent-policy.mjs";
import { localStatus, updateSettings, writeSettings } from "./settings.mjs";

const dirs = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const shipped = (name) => readFileSync(new URL(`../../scorers/${name}/scorer.md`, import.meta.url), "utf8");

// A factory whose clone has the shipped scorers (with `passing` overrides)
// and a factory.json with `policy`.
function factoryWith({ policy = {}, passing = {}, scorers = ["confidence", "quality", "safety"], local } = {}) {
  const root = mkdtempSync(join(tmpdir(), "scorer-gate-"));
  dirs.push(root);
  const config = loadConfig({ FACTORY_WORKSPACE: root });
  mkdirSync(join(config.cloneDir, ".jaiph", "factory"), { recursive: true });
  writeFileSync(join(config.cloneDir, ".jaiph", "factory", "factory.json"), JSON.stringify({ policy }));
  for (const name of scorers) {
    const file = join(config.cloneDir, scorerPath(name));
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, passing[name] === undefined ? shipped(name) : shipped(name).replace(/^passingScore:.*$/m, `passingScore: ${passing[name]}`));
  }
  if (local) {
    mkdirSync(config.stateDir, { recursive: true });
    writeFileSync(join(config.stateDir, "local.json"), JSON.stringify(local));
  }
  loadBehaviour(config);
  const saved = [];
  const factory = {
    config,
    store: new Store(join(root, "ledger")),
    clock: { wall: () => 0 },
    log: () => {},
    async saveFiles(files, message) {
      saved.push({ files, message });
      return { run_id: "r1" };
    },
  };
  factory.policyGate = () => policyGate(factory);
  Object.defineProperty(factory, "policy", { get: () => policyGate(factory).policy });
  factory.writeSettings = (...args) => writeSettings(factory, ...args);
  return { factory, saved };
}

test("the minimum is the scorer file's lowest passing label", () => {
  const { factory } = factoryWith({ passing: { confidence: 0.5, quality: 0.6, safety: 0.9 } });
  const gate = policyGate(factory);
  assert.equal(gate.policy.min_confidence, 5);
  assert.equal(gate.policy.min_quality, 6);
  assert.equal(gate.policy.min_safety, 9);
  assert.deepEqual(gate.scorers.quality, { path: scorerPath("quality"), error: "", passing_score: 0.6, minimum: 6, raised_to: null });
});

test("a value in factory.json or on this machine can only raise a scorer's minimum", () => {
  const { factory } = factoryWith({ policy: { min_confidence: 9, min_quality: 3, rebuild_below_quality: 2, min_safety: 11 }, passing: { confidence: 0.7, quality: 0.7 } });
  const gate = policyGate(factory);
  assert.equal(gate.policy.min_confidence, 9, "raised by factory.json");
  assert.equal(gate.scorers.confidence.raised_to, 9);
  assert.equal(gate.policy.min_quality, 7, "a lower factory.json value does not lower the file's");
  assert.equal(gate.policy.min_safety, 11, "11 still means every plan and patch waits");
  const machine = factoryWith({ local: { policy: { min_quality: 6 } } }).factory;
  assert.equal(policyGate(machine).policy.min_quality, 7);
  assert.deepEqual(localStatus(machine).loose, [], "a lower value on this machine loosens nothing");
});

test("a missing scorer, or one in the band format, leaves the policy value as before", () => {
  const { factory } = factoryWith({ policy: { min_confidence: 4 }, scorers: ["quality"] });
  const gate = policyGate(factory);
  assert.equal(gate.policy.min_confidence, 4);
  assert.equal(gate.scorers.confidence.error, "missing");
  const old = factoryWith({ policy: { min_quality: 6 } });
  writeFileSync(join(old.factory.config.cloneDir, scorerPath("quality")), "---\nlabels:\n  - value: \"9-10\"\n    score: 0.9\npassingScore: 0.7\n---\nOld bands.\n");
  const read = policyGate(old.factory);
  assert.equal(read.policy.min_quality, 6);
  assert.match(read.scorers.quality.error, /bands/);
});

test("rebuild_below_quality never sits above the quality that passes", () => {
  const { factory } = factoryWith({ passing: { quality: 0.3 } });
  assert.equal(policyGate(factory).policy.rebuild_below_quality, 3);
});

test("Settings writes a minimum into its scorer file and drops it from factory.json, in one commit", async () => {
  const { factory, saved } = factoryWith({ policy: { min_confidence: 7, min_quality: 7, rebuild_below_quality: 5, min_safety: 8, auto_land: "low" } });
  await updateSettings(factory, { policy: { min_confidence: 6, min_quality: 8, rebuild_below_quality: 5 } });
  assert.equal(saved.length, 1);
  const byPath = Object.fromEntries(saved[0].files.map((file) => [file.path, file.content]));
  assert.match(byPath[scorerPath("confidence")], /^passingScore: 0\.6$/m);
  assert.match(byPath[scorerPath("quality")], /^passingScore: 0\.8$/m);
  const json = JSON.parse(byPath[".jaiph/factory/factory.json"]);
  assert.equal("min_confidence" in json.policy, false);
  assert.equal("min_quality" in json.policy, false);
  assert.equal(json.policy.rebuild_below_quality, 5);
  assert.equal(json.policy.min_safety, 8, "a key the page did not change stays");
});

test("safety 11 and a scorer the gate cannot use stay in factory.json", async () => {
  const { factory, saved } = factoryWith({ scorers: ["confidence", "quality"] });
  await updateSettings(factory, { policy: { min_safety: 11 } });
  assert.deepEqual(saved[0].files.map((file) => file.path), [".jaiph/factory/factory.json"]);
  assert.equal(JSON.parse(saved[0].files[0].content).policy.min_safety, 11);
});

test("a quality minimum below rebuild_below_quality is refused", async () => {
  const { factory, saved } = factoryWith();
  await assert.rejects(updateSettings(factory, { policy: { min_quality: 4 } }), /rebuild_below_quality \(5\) must not be above policy.min_quality \(4\)/);
  assert.equal(saved.length, 0);
});
