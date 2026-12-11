import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { openLedger } from "../boot.mjs";
import { CURRENT_SCHEMA } from "../core/schema.mjs";
import { Store } from "../ledger/index.mjs";
import { loadBehaviour, loadConfig } from "../workspace/index.mjs";
import { id, rewriteFactoryKeys, touches, up } from "./0004-factory-keys.mjs";
import { rewriteSafetyKeys } from "./0009-safety.mjs";

const dirs = [];
const fixtureFile = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "0004-factory-keys", "factory.json");
const original = readFileSync(fixtureFile, "utf8");
const summary = "pull_env is now ship_env; removed policy.build_floor_percent and policy.max_drift_minutes";
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function fresh() {
  const state = mkdtempSync(join(tmpdir(), "m0004-"));
  dirs.push(state);
  mkdirSync(join(state, "ledger"), { recursive: true });
  writeFileSync(join(state, "version.json"), `${JSON.stringify({ schema_version: 2, factory_version: "0.0.0" }, null, 2)}\n`);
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

test("pull_env becomes ship_env and the dropped policy keys go, without touching the rest", () => {
  assert.equal(id, "0004-factory-keys");
  assert.deepEqual(touches, ["factory.json", "ledger"]);
  const raw = JSON.parse(original);
  const { next, changed, summary: text } = rewriteFactoryKeys(raw);
  assert.equal(changed, true);
  assert.equal(text, summary);
  assert.equal(raw.pull_env[0], "DEPLOY_TOKEN", "the input object is not rewritten");
  assert.deepEqual(Object.keys(next), ["check", "ship_env", "policy", "project"]);
  assert.deepEqual(next.ship_env, ["DEPLOY_TOKEN"]);
  assert.equal(next.policy.auto_update, false);
  assert.equal(next.policy.risk_threshold, 3);
  assert.equal(next.policy.auto_merge, "low");
  assert.equal("build_floor_percent" in next.policy, false);
  assert.equal("max_drift_minutes" in next.policy, false);
  assert.equal(next.project, "kept");
  const again = rewriteFactoryKeys(next);
  assert.equal(again.changed, false);
  const both = { ship_env: ["KEEP"], pull_env: ["DROP"], check: "npm test" };
  const kept = rewriteFactoryKeys(both);
  assert.deepEqual(kept.next, { ship_env: ["KEEP"], check: "npm test" });
  assert.equal(kept.summary, "removed pull_env because ship_env is already set");
  assert.throws(() => rewriteFactoryKeys({ pull_env: "DEPLOY_TOKEN" }), /pull_env must be a list of environment variable names to become ship_env/);
});

test("key renames become a commit and an Activity note, and a second start changes nothing", async () => {
  const state = fresh();
  const { clone, file } = initClone(state, original);
  const edited = JSON.parse(original);
  edited.note = "local";
  writeFileSync(file, `${JSON.stringify(edited, null, 2)}\n`);
  writeFileSync(join(clone, "DIRTY.md"), "leave this uncommitted\n");
  writeFileSync(join(clone, "STAGED.md"), "leave this staged\n");
  git(clone, "add", "STAGED.md");

  await migrate(state, clone);

  const saved = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(saved.ship_env, ["DEPLOY_TOKEN"]);
  assert.equal("pull_env" in saved, false);
  assert.equal("build_floor_percent" in saved.policy, false);
  assert.equal("max_drift_minutes" in saved.policy, false);
  assert.equal(saved.policy.auto_update, false);
  assert.equal(saved.policy.auto_land, "low");
  assert.equal("auto_merge" in saved.policy, false);
  assert.equal(saved.project, "kept");
  assert.equal(saved.note, "local", "an uncommitted edit of factory.json is kept");
  assert.equal(git(clone, "rev-list", "--count", "HEAD"), "4", "the base, these keys, the land keys (0005) and risk_threshold (0009)");
  assert.equal(git(clone, "log", "-1", "--format=%an %ae"), "Jaiph Factory no-reply@jaiph.org");
  assert.match(git(clone, "log", "--format=%s"), new RegExp(`Rewrite factory.json: ${summary.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.equal(git(clone, "show", "--name-only", "--format=", "HEAD"), ".jaiph/factory/factory.json");
  assert.match(git(clone, "status", "--porcelain"), /DIRTY\.md/);
  assert.match(git(clone, "diff", "--cached", "--name-only"), /STAGED\.md/);
  assert.equal(git(clone, "show", "--name-only", "--format=", "HEAD").includes("STAGED.md"), false);
  assert.equal(git(clone, "show", "--name-only", "--format=", "HEAD").includes("DIRTY.md"), false);
  const store = new Store(join(state, "ledger"));
  assert.equal(store.dispatches().some((row) => row.kind === "control" && row.by === "factory" && row.note === `Rewrote factory.json: ${summary}.`), true);
  assert.equal(JSON.parse(readFileSync(join(state, "version.json"), "utf8")).schema_version, CURRENT_SCHEMA);

  const head = git(clone, "rev-parse", "HEAD");
  const bytes = readFileSync(file);
  const dispatch = readFileSync(join(state, "ledger", "dispatch.csv"));
  const status = git(clone, "status", "--porcelain");
  await migrate(state, clone);
  assert.equal(git(clone, "rev-parse", "HEAD"), head);
  assert.equal(readFileSync(file).equals(bytes), true);
  assert.equal(readFileSync(join(state, "ledger", "dispatch.csv")).equals(dispatch), true);
  assert.equal(git(clone, "status", "--porcelain"), status);
  let calls = 0;
  await up({ store, factoryJson: file, commitFactoryFile() { calls += 1; } });
  assert.equal(calls, 0, "running the migration again does not commit");
});

test("the rewritten ship_env is what a start reads from factory.json", async () => {
  const state = fresh();
  const { clone } = initClone(state, original);
  await migrate(state, clone);
  const config = loadBehaviour(loadConfig({ FACTORY_WORKSPACE: clone, FACTORY_STATE: state }));
  assert.deepEqual(config.shipEnv, ["DEPLOY_TOKEN"]);
  assert.equal(config.legacyBuildFloor, false);
  assert.equal(readFileSync(join(state, "ship-env-names"), "utf8"), "DEPLOY_TOKEN\n");
});

test("a factory.json that already has the new keys is not committed", async () => {
  const state = fresh();
  const { next } = rewriteFactoryKeys(JSON.parse(original));
  next.policy.auto_land = next.policy.auto_merge;
  delete next.policy.auto_merge;
  const { next: safe } = rewriteSafetyKeys(next);
  const { clone } = initClone(state, `${JSON.stringify(safe, null, 2)}\n`);
  const head = git(clone, "rev-parse", "HEAD");
  await migrate(state, clone);
  assert.equal(git(clone, "rev-parse", "HEAD"), head);
  assert.equal(new Store(join(state, "ledger")).dispatches().some((row) => row.note.includes("Rewrote factory.json")), false);
});

test("a clone that cannot take the commit is restored from the snapshot", async () => {
  const state = fresh();
  const clone = join(state, "clone");
  const file = join(clone, ".jaiph", "factory", "factory.json");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, original);
  const error = await migrate(state, clone).then(() => null, (caught) => caught);
  assert.match(error.message, /Migration 0004-factory-keys failed \(the clone is not a git repository, so factory.json was not rewritten\), the backup at \S+ was restored, and the factory did not start\./);
  const backup = error.message.match(/backup at (\S+) was restored/)[1];
  assert.equal(readFileSync(join(backup, "factory.json"), "utf8"), original);
  assert.equal(readFileSync(file, "utf8"), original);
  assert.equal(JSON.parse(readFileSync(join(state, "version.json"), "utf8")).schema_version, 2);

  const repo = fresh();
  const { clone: mid, file: midFile } = initClone(repo, original);
  const head = git(mid, "rev-parse", "HEAD");
  writeFileSync(join(mid, ".git", "MERGE_HEAD"), `${head}\n`);
  const blocked = await migrate(repo, mid).then(() => null, (caught) => caught);
  assert.match(blocked.message, /unfinished git operation, so factory.json was not rewritten/);
  assert.equal(readFileSync(midFile, "utf8"), original);
  assert.equal(git(mid, "rev-parse", "HEAD"), head);
  assert.equal(existsSync(join(repo, "version.json")), true);
});

test("a pull_env value that cannot become ship_env is left unchanged", async () => {
  const state = fresh();
  const text = `${JSON.stringify({ pull_env: "DEPLOY_TOKEN", check: "npm test" }, null, 2)}\n`;
  const { clone, file } = initClone(state, text);
  const head = git(clone, "rev-parse", "HEAD");
  const error = await migrate(state, clone).then(() => null, (caught) => caught);
  assert.match(error.message, /pull_env must be a list of environment variable names to become ship_env/);
  assert.equal(readFileSync(file, "utf8"), text);
  assert.equal(git(clone, "rev-parse", "HEAD"), head);
});
