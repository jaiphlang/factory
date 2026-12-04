// Start-up for the ledger: record the schema, snapshot, run migrations, and
// restore the snapshot if one fails. main.mjs calls openLedger before the
// workers start. A newer schema is refused here and again by the ledger.

import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { ACTIVE_STATES, CURRENT_SCHEMA, Store, inspectLedger, refuseNewer, versionPath, writeVersion } from "./ledger/index.mjs";
import { loadMigrations, validateMigrations } from "./migrations/index.mjs";
import { commitFactoryFile, migratePolicy, rollbackBackupName } from "./workspace/index.mjs";

export { ACTIVE_STATES };

const KEEP_BACKUPS = 5;
const FACTORY_JSON = ".jaiph/factory/factory.json";
const BACKUP_NAME = /^(\d+)-(\d+)-(\d{8}T\d+Z)(?:-(\d+))?$/;

let tempSeq = 0;

function oneLine(error) {
  return String(error?.message ?? error).split("\n")[0].replace(/[\s.]+$/, "");
}

function stampOf(date) {
  return date.toISOString().replace(/[-:]/g, "").replace(".", "");
}

function writeAtomic(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${tempSeq += 1}.tmp`;
  try {
    writeFileSync(temp, data);
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

function backupNames(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => BACKUP_NAME.test(name)).sort((a, b) => {
    const [, , , stampA, extraA] = BACKUP_NAME.exec(a);
    const [, , , stampB, extraB] = BACKUP_NAME.exec(b);
    return stampA < stampB ? -1 : stampA > stampB ? 1 : Number(extraA ?? 0) - Number(extraB ?? 0);
  });
}

function pruneBackups(dir, stateDir) {
  const names = backupNames(dir);
  const keep = rollbackBackupName(stateDir);
  const saved = new Set(names.slice(-KEEP_BACKUPS));
  if (keep && names.includes(keep)) saved.add(keep);
  for (const name of names) {
    if (!saved.has(name)) rmSync(join(dir, name), { recursive: true, force: true });
  }
}

function snapshot({ stateDir, ledgerDir, factoryJson, from, to, now }) {
  const backups = join(stateDir, "backups");
  mkdirSync(backups, { recursive: true });
  const stamp = stampOf(now());
  let name = `${from}-${to}-${stamp}`;
  let extra = 2;
  while (existsSync(join(backups, name))) name = `${from}-${to}-${stamp}-${extra++}`;
  const dir = join(backups, name);
  mkdirSync(dir);
  cpSync(ledgerDir, join(dir, "ledger"), { recursive: true, dereference: false });
  const stateFile = join(ledgerDir, "state.json");
  if (existsSync(stateFile)) cpSync(stateFile, join(dir, "state.json"));
  if (factoryJson && existsSync(factoryJson)) cpSync(factoryJson, join(dir, "factory.json"));
  pruneBackups(backups, stateDir);
  return dir;
}

function replaceDir(dest, src) {
  const parent = dirname(dest);
  const temp = join(parent, `.restore-${process.pid}-${tempSeq += 1}`);
  const aside = `${dest}.aside-${process.pid}-${tempSeq}`;
  cpSync(src, temp, { recursive: true, dereference: false });
  try {
    if (existsSync(dest)) renameSync(dest, aside);
    renameSync(temp, dest);
  } catch (error) {
    if (!existsSync(dest) && existsSync(aside)) renameSync(aside, dest);
    rmSync(temp, { recursive: true, force: true });
    throw error;
  }
  rmSync(aside, { recursive: true, force: true });
}

function restore({ backup, ledgerDir, factoryJson }) {
  replaceDir(ledgerDir, join(backup, "ledger"));
  const stateFile = join(backup, "state.json");
  if (existsSync(stateFile)) writeAtomic(join(ledgerDir, "state.json"), readFileSync(stateFile));
  if (!factoryJson) return;
  const saved = join(backup, "factory.json");
  if (existsSync(saved)) writeAtomic(factoryJson, readFileSync(saved));
  else if (existsSync(factoryJson)) rmSync(factoryJson);
}

function rememberFactory(ledgerDir, factoryVersion) {
  const path = versionPath(ledgerDir);
  let data = null;
  try {
    data = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    data = null;
  }
  if (data?.schema_version === CURRENT_SCHEMA && data.factory_version === factoryVersion) return;
  writeVersion(path, { schema_version: CURRENT_SCHEMA, factory_version: factoryVersion });
}

function failureMessage(id, error, backup, restoreError) {
  const detail = oneLine(error);
  const what = id === "opening the ledger" ? "Opening the ledger" : `Migration ${id}`;
  if (restoreError) {
    return `${what} failed (${detail}), and restoring ${backup} also failed (${oneLine(restoreError)}), so the factory did not start.`;
  }
  return `${what} failed (${detail}), the backup at ${backup} was restored, and the factory did not start.`;
}

// Opens the ledger for this process. A new ledger is stamped with the current
// schema and factory version. An older one is snapshotted, migrated, and
// stamped. A failed migration restores the snapshot and throws one sentence.
export async function openLedger({ stateDir, factoryVersion = "", cloneDir = "", home = "", migrations, now = () => new Date() } = {}) {
  mkdirSync(stateDir, { recursive: true });
  const loaded = validateMigrations(migrations ?? await loadMigrations());
  const ledgerDir = join(stateDir, "ledger");
  const found = inspectLedger(ledgerDir);
  refuseNewer(found);
  if (found.schema === CURRENT_SCHEMA) {
    const store = await Store.open(ledgerDir, { factoryVersion });
    rememberFactory(ledgerDir, factoryVersion);
    return store;
  }
  const factoryJson = cloneDir ? join(cloneDir, FACTORY_JSON) : "";
  const backup = snapshot({ stateDir, ledgerDir, factoryJson, from: found.schema, to: CURRENT_SCHEMA, now });
  const ctx = {
    stateDir, ledgerDir, factoryVersion, factoryJson, cloneDir, home, migratePolicy,
    fromSchema: found.schema, toSchema: CURRENT_SCHEMA,
    commitFactoryFile: cloneDir ? (content, message) => commitFactoryFile(cloneDir, FACTORY_JSON, content, message) : undefined,
  };
  try {
    ctx.store = await Store.open(ledgerDir, { migrating: true, factoryVersion });
    for (const migration of loaded) {
      if (Number(migration.id.slice(0, 4)) <= found.schema) continue;
      try {
        await migration.up(ctx);
      } catch (error) {
        error.migrationId = migration.id;
        throw error;
      }
    }
    writeVersion(versionPath(ledgerDir), { schema_version: CURRENT_SCHEMA, factory_version: factoryVersion });
    return ctx.store;
  } catch (error) {
    let restoreError = null;
    try {
      restore({ backup, ledgerDir, factoryJson });
    } catch (failed) {
      restoreError = failed;
    }
    const id = error.migrationId ?? "opening the ledger";
    throw new Error(failureMessage(id, error, backup, restoreError));
  }
}
