import assert from "node:assert/strict";
import { cpSync, existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { openLedger } from "./boot.mjs";
import { CURRENT_SCHEMA, newerSchemaMessage, olderSchemaMessage } from "./core/schema.mjs";
import { loadMigrations } from "./migrations/index.mjs";

const dirs = [];
const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const fixture = join(here, "migrations", "fixtures", "0001-proposed");
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function freshDir() {
  const dir = mkdtempSync(join(tmpdir(), "boot-"));
  dirs.push(dir);
  return dir;
}

function stageOld() {
  const state = freshDir();
  cpSync(join(fixture, "ledger"), join(state, "ledger"), { recursive: true });
  return state;
}

function files(dir) {
  const out = [];
  const walk = (current) => {
    if (!existsSync(current)) return;
    for (const name of readdirSync(current).sort()) {
      const path = join(current, name);
      if (lstatSync(path).isDirectory()) walk(path);
      else out.push([relative(dir, path), readFileSync(path).toString("hex")]);
    }
  };
  walk(dir);
  return out;
}

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "vendor" || name === ".git") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (/\.(mjs|js|sh)$/.test(name)) out.push(path);
  }
  return out;
}

test("a fresh install records the current schema and factory version", async () => {
  const state = freshDir();
  await openLedger({ stateDir: state, factoryVersion: version, cloneDir: join(state, "clone") });
  assert.equal(existsSync(join(state, "ledger", "version.json")), false);
  assert.equal(readFileSync(join(state, "version.json"), "utf8"), `${JSON.stringify({ schema_version: CURRENT_SCHEMA, factory_version: version }, null, 2)}\n`);
  assert.equal(existsSync(join(state, "backups")), false);
  const ledger = files(join(state, "ledger"));
  const recorded = readFileSync(join(state, "version.json"));
  await openLedger({ stateDir: state, factoryVersion: version, cloneDir: join(state, "clone") });
  assert.deepEqual(files(join(state, "ledger")), ledger);
  assert.equal(readFileSync(join(state, "version.json")).equals(recorded), true);
  assert.equal(existsSync(join(state, "backups")), false);
  const main = readFileSync(join(here, "main.mjs"), "utf8");
  assert.match(main, /openLedger\(\{ stateDir: config\.stateDir, factoryVersion: config\.version, cloneDir: config\.cloneDir, home: config\.home \}\)/);
  const openAt = main.indexOf("await openLedger(");
  const loadAt = main.indexOf("loadBehaviour(config)");
  assert.ok(openAt !== -1 && loadAt !== -1 && openAt < loadAt, "the key rewrite commits before factory.json is read");
});

test("a failing migration restores the backup and refuses to start", async () => {
  const state = stageOld();
  const clone = join(state, "clone");
  const factory = join(clone, ".jaiph", "factory", "factory.json");
  mkdirSync(dirname(factory), { recursive: true });
  const original = `${JSON.stringify({ check: "npm test" }, null, 2)}\n`;
  writeFileSync(factory, original);
  const migrations = (await loadMigrations()).map((migration) => (migration.id === "0002-state-keys" ? {
    id: "0002-state-keys",
    touches: ["state.json"],
    async up(ctx) {
      writeFileSync(ctx.factoryJson, "{ broken");
      ctx.store.state.paused = true;
      await ctx.store.saveState();
      await ctx.store.transition(ctx.store.getIssue("I-0004"), "rejected", "factory", "nope");
      throw new Error("disk full");
    },
  } : migration));
  const error = await openLedger({ stateDir: state, factoryVersion: version, cloneDir: clone, migrations }).then(() => null, (caught) => caught);
  assert.ok(error);
  assert.match(error.message, /^Migration 0002-state-keys failed \(disk full\), the backup at \S+ was restored, and the factory did not start\.$/);
  const backup = error.message.match(/backup at (\S+) was restored/)[1];
  assert.equal(existsSync(join(backup, "ledger", "issues", "I-0001.md")), true);
  assert.equal(existsSync(join(backup, "state.json")), true);
  assert.equal(readFileSync(join(backup, "factory.json"), "utf8"), original);
  assert.match(readFileSync(join(state, "ledger", "issues", "I-0001.md"), "utf8"), /state: "proposed"/);
  assert.equal(readFileSync(join(state, "ledger", "history.csv"), "utf8").includes("sent to triage"), false);
  assert.equal(JSON.parse(readFileSync(join(state, "ledger", "state.json"), "utf8")).paused, false);
  assert.equal(readFileSync(factory, "utf8"), original);
  assert.equal(existsSync(join(state, "version.json")), false);
  assert.deepEqual(temps(state), []);
});

test("a newer schema refuses to start and is not snapshotted", async () => {
  const state = stageOld();
  const newer = CURRENT_SCHEMA + 1;
  writeFileSync(join(state, "version.json"), `${JSON.stringify({ schema_version: newer, factory_version: "99.0.0" }, null, 2)}\n`);
  const before = files(state);
  const error = await openLedger({ stateDir: state, factoryVersion: version }).then(() => null, (caught) => caught);
  assert.equal(error.message, newerSchemaMessage(newer));
  assert.deepEqual(files(state), before);
  assert.equal(existsSync(join(state, "backups")), false);
});

test("an unreadable version refuses to start", async () => {
  const state = stageOld();
  const issue = readFileSync(join(state, "ledger", "issues", "I-0001.md"));
  writeFileSync(join(state, "version.json"), "{\n");
  const error = await openLedger({ stateDir: state, factoryVersion: version }).then(() => null, (caught) => caught);
  assert.match(error.message, /cannot be read, so the factory did not start\.$/);
  assert.equal(readFileSync(join(state, "ledger", "issues", "I-0001.md")).equals(issue), true);
  assert.equal(existsSync(join(state, "backups")), false);
});

test("only the last 5 snapshots are kept", async () => {
  const state = stageOld();
  for (let i = 0; i < 6; i += 1) {
    if (i > 0) writeFileSync(join(state, "version.json"), `${JSON.stringify({ schema_version: 0, factory_version: "0.0.0" }, null, 2)}\n`);
    await openLedger({ stateDir: state, factoryVersion: version, now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, i)) });
  }
  const names = readdirSync(join(state, "backups")).sort();
  assert.equal(names.length, 5);
  assert.equal(names.includes(`0-${CURRENT_SCHEMA}-20260101T000000000Z`), false);
  assert.equal(names.includes(`0-${CURRENT_SCHEMA}-20260101T000005000Z`), true);
});

test("a snapshot named by an in-progress update is kept past the newest five", async () => {
  const state = stageOld();
  await openLedger({ stateDir: state, factoryVersion: version, now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, 0)) });
  const kept = `0-${CURRENT_SCHEMA}-20260101T000000000Z`;
  writeFileSync(join(state, "update.json"), `${JSON.stringify({ backup: join(state, "backups", kept) })}\n`);
  for (let i = 1; i < 6; i += 1) {
    writeFileSync(join(state, "version.json"), `${JSON.stringify({ schema_version: 0, factory_version: "0.0.0" }, null, 2)}\n`);
    await openLedger({ stateDir: state, factoryVersion: version, now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, i)) });
  }
  const names = readdirSync(join(state, "backups")).sort();
  assert.equal(names.includes(kept), true);
  assert.equal(names.length, 6);
});

// The page's example numbers stay put as migrations are added; the wording is what must match.
const wording = (sentence) => new RegExp(sentence.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\d+/g, "\\d+"));

test("the documented start-up refusals match the sentences start prints", () => {
  const updating = readFileSync(join(root, "docs", "updating.md"), "utf8");
  assert.match(updating, /Migration 0002-state-keys failed \(disk full\), the backup at/);
  assert.match(updating, /the backup at <path> was restored, and the factory did not start\./);
  assert.match(updating, wording(newerSchemaMessage(CURRENT_SCHEMA + 1)));
  assert.match(updating, wording(olderSchemaMessage(0)));
  assert.match(updating, /cannot be read, so the factory did not start\./);
  assert.match(updating, /Only the last five snapshots are kept/);
});

test("every ledger opener other than start migrates or refuses, and does not skip the guard", () => {
  const files = ["server", "bin", "scripts", "chaos", "test"].flatMap((dir) => walk(join(root, dir)));
  const opens = (file) => /new Store\(|Store\.open\(/.test(readFileSync(file, "utf8"));
  const openers = files.filter(opens).map((file) => relative(root, file)).sort();
  assert.deepEqual(openers.filter((file) => !file.endsWith(".test.mjs") && file !== "server/ledger/index.mjs"), ["server/boot.mjs"]);
  const bypass = files.filter((file) => /migrating\s*:\s*true/.test(readFileSync(file, "utf8"))).map((file) => relative(root, file)).sort();
  for (const file of bypass) {
    const allowed = file === "server/boot.mjs" || (/^server\/(migrations|ledger)\//.test(file) && file.endsWith(".test.mjs"));
    assert.equal(allowed, true, `${file} opens an older ledger without the start-up migration`);
  }
  assert.equal(opens(join(root, "bin", "factory")), false);
});

function temps(dir) {
  const out = [];
  const walkTemps = (current) => {
    for (const name of readdirSync(current)) {
      const path = join(current, name);
      if (name.includes(".tmp") || name.includes(".aside") || name.startsWith(".restore-")) out.push(path);
      if (lstatSync(path).isDirectory()) walkTemps(path);
    }
  };
  walkTemps(dir);
  return out;
}
