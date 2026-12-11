import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { CURRENT_SCHEMA, newerSchemaMessage, olderSchemaMessage } from "../core/schema.mjs";
import { Store } from "./index.mjs";

const dirs = [];
const here = dirname(fileURLToPath(import.meta.url));
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function stateDir() {
  const dir = mkdtempSync(join(tmpdir(), "ledger-guard-"));
  dirs.push(dir);
  return dir;
}

function stageOld() {
  const state = stateDir();
  cpSync(join(here, "../migrations/fixtures/0001-proposed/ledger"), join(state, "ledger"), { recursive: true });
  return state;
}

function files(dir) {
  const out = [];
  const walk = (current) => {
    if (!existsSync(current)) return;
    for (const name of readdirSync(current).sort()) {
      const path = join(current, name);
      let directory = false;
      try {
        readdirSync(path);
        directory = true;
      } catch {
        directory = false;
      }
      if (directory) walk(path);
      else out.push([relative(dir, path), readFileSync(path).toString("hex")]);
    }
  };
  walk(dir);
  return out;
}

test("a new ledger records the current schema beside ledger/", async () => {
  const state = stateDir();
  new Store(join(state, "ledger"), { factoryVersion: "0.1.0" });
  assert.equal(existsSync(join(state, "ledger", "version.json")), false);
  assert.deepEqual(JSON.parse(readFileSync(join(state, "version.json"), "utf8")), {
    schema_version: CURRENT_SCHEMA, factory_version: "0.1.0",
  });
  new Store(join(state, "ledger"));
});

test("a ledger path that is not named ledger records the schema inside it", async () => {
  const dir = stateDir();
  new Store(dir, { factoryVersion: "0.1.0" });
  assert.equal(JSON.parse(readFileSync(join(dir, "version.json"), "utf8")).schema_version, CURRENT_SCHEMA);
  new Store(dir);
});

test("an older ledger is refused and not changed", async () => {
  const state = stageOld();
  const ledger = join(state, "ledger");
  const before = files(ledger);
  assert.throws(() => new Store(ledger), (error) => {
    assert.equal(error.message, olderSchemaMessage(0));
    return true;
  });
  assert.deepEqual(files(ledger), before);
  assert.equal(existsSync(join(state, "version.json")), false);
  assert.equal(existsSync(join(ledger, "inbox")), false);
});

test("a newer schema and an unreadable version are refused and not changed", async () => {
  const state = stageOld();
  const ledger = join(state, "ledger");
  const version = join(state, "version.json");
  writeFileSync(version, `${JSON.stringify({ schema_version: CURRENT_SCHEMA + 1, factory_version: "9.0.0" }, null, 2)}\n`);
  const before = files(state);
  assert.throws(() => new Store(ledger), (error) => {
    assert.equal(error.message, newerSchemaMessage(CURRENT_SCHEMA + 1));
    return true;
  });
  assert.deepEqual(files(state), before);
  writeFileSync(version, "{\n");
  assert.throws(() => new Store(ledger), /cannot be read, so the factory did not start/);
  writeFileSync(version, `${JSON.stringify({ schema_version: "2", factory_version: "0.1.0" })}\n`);
  assert.throws(() => new Store(ledger), /cannot be read, so the factory did not start/);
  assert.equal(readFileSync(join(ledger, "issues", "I-0001.md"), "utf8").includes("proposed"), true);
});
