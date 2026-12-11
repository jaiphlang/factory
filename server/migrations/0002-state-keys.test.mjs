import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { openLedger } from "../boot.mjs";
import { CURRENT_SCHEMA } from "../core/schema.mjs";
import { Store } from "../ledger/index.mjs";
import { migratePolicy } from "../workspace/index.mjs";
import { id, touches, up } from "./0002-state-keys.mjs";

const dirs = [];
const fixture = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "0002-state-keys");
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function stage() {
  const state = mkdtempSync(join(tmpdir(), "m0002-"));
  dirs.push(state);
  cpSync(join(fixture, "ledger"), join(state, "ledger"), { recursive: true });
  if (existsSync(join(fixture, "version.json"))) cpSync(join(fixture, "version.json"), join(state, "version.json"));
  return state;
}

test("old policy keys in state.json are rewritten, and a second start leaves the file", async () => {
  assert.equal(id, "0002-state-keys");
  assert.deepEqual(touches, ["state.json"]);
  const state = stage();
  const ledger = join(state, "ledger");
  const old = JSON.parse(readFileSync(join(ledger, "state.json"), "utf8")).policy;
  const issue = readFileSync(join(ledger, "issues", "I-0001.md"));
  await openLedger({ stateDir: state, factoryVersion: "0.1.0" });
  const store = new Store(ledger);
  assert.deepEqual(store.state.policy, migratePolicy(old));
  assert.equal(store.state.policy.min_safety, 1, "plan_approval never is the lowest minimum safety");
  assert.equal("plan_approval" in store.state.policy, false);
  assert.equal("fallback" in store.state.policy, true, "a key this migration does not know stays");
  assert.equal(store.state.check, "npm test");
  assert.equal(store.state.schedules.nightly.cron, "0 3 * * *");
  assert.equal(store.state.schedules.nightly.enabled, false);
  assert.equal(store.state.schedules.nightly.last.run_id, "r1");
  assert.equal(store.getIssue("I-0001").state, "queued");
  assert.equal(readFileSync(join(ledger, "issues", "I-0001.md")).equals(issue), true);
  const saved = readFileSync(join(ledger, "state.json"));
  await openLedger({ stateDir: state, factoryVersion: "0.1.0" });
  assert.equal(readFileSync(join(ledger, "state.json")).equals(saved), true);
  assert.equal(JSON.parse(readFileSync(join(state, "version.json"), "utf8")).schema_version, CURRENT_SCHEMA);
});

test("an existing risk threshold is kept, as minimum safety 11 minus it, and running the rewrite again writes nothing", async () => {
  const state = mkdtempSync(join(tmpdir(), "m0002-keep-"));
  dirs.push(state);
  const ledger = join(state, "ledger");
  const store = new Store(ledger);
  const old = { plan_approval: "always", risk_threshold: 4, usage_threshold: 1, max_parallel_builds: 2 };
  store.state.policy = old;
  await store.saveState();
  await up({ store, migratePolicy });
  assert.deepEqual(store.state.policy, migratePolicy(old));
  assert.equal(store.state.policy.min_safety, 7);
  const saved = readFileSync(join(ledger, "state.json"));
  await up({ store, migratePolicy });
  assert.equal(readFileSync(join(ledger, "state.json")).equals(saved), true);
});
