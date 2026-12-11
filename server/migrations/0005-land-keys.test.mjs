import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { openLedger } from "../boot.mjs";
import { CURRENT_SCHEMA } from "../core/schema.mjs";
import { mergeDecision } from "../factory/gates.mjs";
import { Store } from "../ledger/index.mjs";
import { legacyNotes, loadBehaviour, loadConfig } from "../workspace/index.mjs";
import { id, rewriteLandKeys, touches, up } from "./0005-land-keys.mjs";
import { rewriteSafetyKeys } from "./0009-safety.mjs";

const dirs = [];
const fixtureFile = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "0005-land-keys", "factory.json");
const original = readFileSync(fixtureFile, "utf8");
const summary = "policy.auto_merge is now policy.auto_land; policy.auto_merge_max_lines is now policy.auto_land_max_lines; policy.merge_batch is now policy.check_batch";
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function fresh() {
  const state = mkdtempSync(join(tmpdir(), "m0005-"));
  dirs.push(state);
  mkdirSync(join(state, "ledger"), { recursive: true });
  writeFileSync(join(state, "version.json"), `${JSON.stringify({ schema_version: 4, factory_version: "0.0.0" }, null, 2)}\n`);
  return state;
}

function git(cwd, ...args) {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8" }).trim();
}

function initClone(state, text) {
  const clone = join(state, "clone");
  const file = join(clone, ".jaiph", "factory", "factory.json");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  git(clone, "init", "-q");
  git(clone, "add", ".");
  git(clone, "commit", "-q", "-m", "init");
  return { clone, file };
}

function migrate(state, clone) {
  return openLedger({ stateDir: state, factoryVersion: "0.1.0", cloneDir: clone });
}

const issue = {
  id: "I-0001", type: "change", source: "human", risk: 1, external: null, untrusted: "",
  review: { recommendation: "merge" }, patch: { check: "passed" },
};

function decision(policy) {
  return mergeDecision({ policy, config: { flowsRel: ".jaiph/factory/flows" } }, issue, { lines: 50, paths: ["src/a.js"] });
}

test("old policy names become the new ones, and the new name wins when both are set", () => {
  assert.equal(id, "0005-land-keys");
  assert.deepEqual(touches, ["factory.json", "ledger"]);
  const raw = JSON.parse(original);
  const { next, changed, summary: text } = rewriteLandKeys(raw);
  assert.equal(changed, true);
  assert.equal(text, summary);
  assert.equal(raw.policy.auto_merge, "low", "the input object is not rewritten");
  assert.deepEqual(Object.keys(next), ["check", "policy", "project"]);
  assert.deepEqual(Object.keys(next.policy), ["risk_threshold", "auto_land", "auto_land_max_lines", "check_batch", "sensitive_paths"]);
  assert.equal(next.policy.auto_land, "low");
  assert.equal(next.policy.auto_land_max_lines, 40);
  assert.equal(next.policy.check_batch, 2);
  assert.equal(next.policy.risk_threshold, 4);
  assert.deepEqual(next.policy.sensitive_paths, ["deploy/"]);
  assert.equal(next.project, "kept");
  assert.equal(rewriteLandKeys(next).changed, false);
  const both = rewriteLandKeys({
    policy: { auto_land: "low", auto_merge: "off", check_batch: 5, merge_batch: 9, auto_land_max_lines: 80, auto_merge_max_lines: 10 },
  });
  assert.equal(both.changed, true);
  assert.deepEqual(both.next.policy, { auto_land: "low", check_batch: 5, auto_land_max_lines: 80 });
  assert.equal(both.summary, "removed policy.auto_merge because policy.auto_land is already set; removed policy.merge_batch because policy.check_batch is already set; removed policy.auto_merge_max_lines because policy.auto_land_max_lines is already set");
  assert.throws(() => rewriteLandKeys({ policy: { auto_merge: "always" } }), /policy\.auto_merge must be low or off to become policy\.auto_land/);
  assert.throws(() => rewriteLandKeys({ policy: { merge_batch: 0 } }), /policy\.merge_batch must be a positive integer to become policy\.check_batch/);
});

test("an old factory.json loads the same before it is migrated, then one commit renames the keys", async () => {
  const state = fresh();
  const { clone, file } = initClone(state, original);
  const before = loadBehaviour(loadConfig({ FACTORY_WORKSPACE: clone, FACTORY_STATE: state }));
  assert.equal(before.policy.auto_land, "low");
  assert.equal(before.policy.auto_land_max_lines, 40);
  assert.equal(before.policy.check_batch, 2);
  assert.equal("auto_merge" in before.policy, false);
  assert.deepEqual(legacyNotes(before), [
    "factory.json sets policy.auto_merge, read as policy.auto_land; policy.auto_merge_max_lines, read as policy.auto_land_max_lines; policy.merge_batch, read as policy.check_batch; policy.risk_threshold, read as policy.min_safety 7; still read this release",
  ]);
  const waiting = decision(before.policy);

  await migrate(state, clone);

  const saved = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(saved.policy.auto_land, "low");
  assert.equal(saved.policy.auto_land_max_lines, 40);
  assert.equal(saved.policy.check_batch, 2);
  assert.equal("auto_merge" in saved.policy, false);
  assert.equal("auto_merge_max_lines" in saved.policy, false);
  assert.equal("merge_batch" in saved.policy, false);
  assert.equal(saved.project, "kept");
  assert.equal(git(clone, "rev-list", "--count", "HEAD"), "3", "the base, these names, then risk_threshold (0009)");
  assert.equal(git(clone, "log", "-1", "--skip=1", "--format=%s"), `Rewrite factory.json: ${summary}`);
  assert.equal(git(clone, "log", "-1", "--format=%s"), "Rewrite factory.json: policy.risk_threshold is now policy.min_safety");
  assert.equal(saved.policy.min_safety, 7, "risk_threshold 4 is minimum safety 7");
  assert.equal("risk_threshold" in saved.policy, false);
  assert.equal(git(clone, "show", "--name-only", "--format=", "HEAD"), ".jaiph/factory/factory.json");
  const store = new Store(join(state, "ledger"));
  assert.equal(store.dispatches().some((row) => row.kind === "control" && row.by === "factory" && row.note === `Rewrote factory.json: ${summary}.`), true);
  assert.equal(JSON.parse(readFileSync(join(state, "version.json"), "utf8")).schema_version, CURRENT_SCHEMA);
  const after = loadBehaviour(loadConfig({ FACTORY_WORKSPACE: clone, FACTORY_STATE: state }));
  assert.deepEqual(decision(after.policy), waiting);
  assert.equal(decision(after.policy).auto, false);
  assert.match(decision(after.policy).reasons.join("\n"), /50 changed lines is over the limit of 40/);
  assert.deepEqual(legacyNotes(after), []);

  const head = git(clone, "rev-parse", "HEAD");
  const bytes = readFileSync(file);
  const dispatch = readFileSync(join(state, "ledger", "dispatch.csv"));
  await migrate(state, clone);
  assert.equal(git(clone, "rev-parse", "HEAD"), head);
  assert.equal(readFileSync(file).equals(bytes), true);
  assert.equal(readFileSync(join(state, "ledger", "dispatch.csv")).equals(dispatch), true);
  let calls = 0;
  await up({ store, factoryJson: file, commitFactoryFile() { calls += 1; } });
  assert.equal(calls, 0, "running the migration again does not commit");
});

test("a factory.json that already has the new names is not committed", async () => {
  const state = fresh();
  const { next } = rewriteSafetyKeys(rewriteLandKeys(JSON.parse(original)).next);
  const { clone } = initClone(state, `${JSON.stringify(next, null, 2)}\n`);
  const head = git(clone, "rev-parse", "HEAD");
  await migrate(state, clone);
  assert.equal(git(clone, "rev-parse", "HEAD"), head);
  assert.equal(new Store(join(state, "ledger")).dispatches().some((row) => row.note.includes("Rewrote factory.json")), false);
});

test("a value that cannot take the new name is left unchanged", async () => {
  const state = fresh();
  const text = `${JSON.stringify({ policy: { auto_merge: "always" }, check: "npm test" }, null, 2)}\n`;
  const { clone, file } = initClone(state, text);
  const head = git(clone, "rev-parse", "HEAD");
  const error = await migrate(state, clone).then(() => null, (caught) => caught);
  assert.match(error.message, /policy\.auto_merge must be low or off to become policy\.auto_land/);
  assert.equal(readFileSync(file, "utf8"), text);
  assert.equal(git(clone, "rev-parse", "HEAD"), head);
  assert.equal(JSON.parse(readFileSync(join(state, "version.json"), "utf8")).schema_version, 4);
});
