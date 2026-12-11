import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { loadBehaviour, loadConfig } from "../workspace/index.mjs";
import { updateSettings, writeSettings } from "./settings.mjs";

const dirs = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function factoryWith(policy) {
  const workspace = mkdtempSync(join(tmpdir(), "settings-land-"));
  dirs.push(workspace);
  const config = loadConfig({ FACTORY_WORKSPACE: workspace, FACTORY_STATE: join(workspace, "state") });
  const file = join(config.cloneDir, ".jaiph", "factory", "factory.json");
  mkdirSync(dirnameOf(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ check: "npm test", policy }, null, 2)}\n`);
  loadBehaviour(config);
  const factory = {
    config,
    store: { state: {}, saveState() {} },
    async saveFiles(files) {
      writeFileSync(file, files[0].content);
      return { run_id: "r1" };
    },
  };
  factory.writeSettings = (change, message, check) => writeSettings(factory, change, message, check);
  return { factory, file };
}

function dirnameOf(file) {
  return join(file, "..");
}

test("a settings save writes the new policy names and drops the old ones", async () => {
  const { factory, file } = factoryWith({
    auto_merge: "off",
    auto_land: "low",
    auto_merge_max_lines: 50,
    merge_batch: 3,
    risk_threshold: 4,
  });
  assert.equal(factory.config.policy.auto_land, "low", "the new name wins when the file has both");
  assert.equal(factory.config.policy.auto_land_max_lines, 50);
  assert.equal(factory.config.policy.check_batch, 3);
  await updateSettings(factory, { policy: { max_agents: 6 } });
  const policy = JSON.parse(readFileSync(file, "utf8")).policy;
  assert.equal(policy.auto_land, "low");
  assert.equal(policy.auto_land_max_lines, 50);
  assert.equal(policy.check_batch, 3);
  assert.equal(policy.max_agents, 6);
  assert.equal(policy.min_safety, 7, "risk_threshold 4 is written as min_safety 11 - 4");
  assert.equal("risk_threshold" in policy, false);
  assert.equal("auto_merge" in policy, false);
  assert.equal("auto_merge_max_lines" in policy, false);
  assert.equal("merge_batch" in policy, false);

  const onlyOld = factoryWith({ auto_merge: "low", auto_merge_max_lines: 80 });
  await updateSettings(onlyOld.factory, { policy: { auto_land: "off" } });
  const written = JSON.parse(readFileSync(onlyOld.file, "utf8")).policy;
  assert.equal(written.auto_land, "off");
  assert.equal(written.auto_land_max_lines, 80);
  assert.equal("auto_merge" in written, false);
  assert.equal("auto_merge_max_lines" in written, false);
});
