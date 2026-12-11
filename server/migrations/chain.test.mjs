import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { openLedger } from "../boot.mjs";
import { CURRENT_SCHEMA } from "../core/schema.mjs";
import { Store } from "../ledger/index.mjs";
import { migratePolicy } from "../workspace/index.mjs";
import { loadMigrations } from "./index.mjs";

const dirs = [];
const fixture = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "0001-proposed");
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function hashTree(dir) {
  const hash = createHash("sha256");
  const walk = (current) => {
    for (const name of readdirSync(current).sort()) {
      const path = join(current, name);
      let directory = false;
      try {
        readdirSync(path);
        directory = true;
      } catch {
        directory = false;
      }
      hash.update(name);
      if (directory) walk(path);
      else hash.update(readFileSync(path));
    }
  };
  walk(dir);
  return hash.digest("hex");
}

test("the oldest fixture migrates in order to the current schema, and a second start does nothing", async () => {
  const state = mkdtempSync(join(tmpdir(), "chain-"));
  dirs.push(state);
  cpSync(join(fixture, "ledger"), join(state, "ledger"), { recursive: true });
  const oldPolicy = JSON.parse(readFileSync(join(state, "ledger", "state.json"), "utf8")).policy;
  const order = [];
  const wrapped = (await loadMigrations()).map((migration) => ({
    id: migration.id,
    touches: migration.touches,
    up(ctx) {
      order.push(migration.id);
      return migration.up(ctx);
    },
  }));
  await openLedger({ stateDir: state, factoryVersion: "0.1.0", migrations: wrapped });
  assert.deepEqual(order, ["0001-proposed", "0002-state-keys", "0003-workflow-upgrade", "0004-factory-keys", "0005-land-keys", "0006-review-first", "0007-review-status", "0008-linear-sync", "0009-safety"]);
  const store = new Store(join(state, "ledger"));
  assert.equal(store.getIssue("I-0001").state, "queued");
  assert.equal(store.getIssue("I-0002").external.trusted, false);
  assert.equal(store.getIssue("I-0003").state, "ready");
  assert.equal(store.getIssue("I-0004").state, "queued");
  assert.equal(store.getIssue("I-0004").history.length, 1);
  assert.deepEqual(store.state.policy, migratePolicy(oldPolicy));
  assert.equal(store.state.check, "npm test");
  assert.equal(store.state.schedules.nightly.cron, "0 3 * * *");
  assert.equal(store.state.schedules.nightly.enabled, true);
  assert.deepEqual(store.state.ships, [{ commit: "abc", at: "2026-01-01T00:00:00.000Z" }]);
  assert.deepEqual(JSON.parse(readFileSync(join(state, "version.json"), "utf8")), {
    schema_version: CURRENT_SCHEMA, factory_version: "0.1.0",
  });
  const ledger = hashTree(join(state, "ledger"));
  const version = readFileSync(join(state, "version.json"));
  const backups = readdirSync(join(state, "backups")).sort();
  assert.equal(backups.length, 1);
  await openLedger({ stateDir: state, factoryVersion: "0.1.0", migrations: wrapped });
  assert.deepEqual(order, ["0001-proposed", "0002-state-keys", "0003-workflow-upgrade", "0004-factory-keys", "0005-land-keys", "0006-review-first", "0007-review-status", "0008-linear-sync", "0009-safety"], "a second start runs no migration");
  assert.equal(hashTree(join(state, "ledger")), ledger);
  assert.equal(readFileSync(join(state, "version.json")).equals(version), true);
  assert.deepEqual(readdirSync(join(state, "backups")).sort(), backups);
});
