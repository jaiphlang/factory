// The numbered migrations, in order. Schema N is the ledger after migration N.

import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { CURRENT_SCHEMA } from "../core/schema.mjs";

const DIR = dirname(fileURLToPath(import.meta.url));
const FILE = /^(\d{4})-[a-z0-9-]+\.mjs$/;

export function validateMigrations(migrations) {
  if (!Array.isArray(migrations) || migrations.length !== CURRENT_SCHEMA) {
    throw new Error(`this factory has ${CURRENT_SCHEMA} migrations; got ${migrations?.length ?? 0}`);
  }
  migrations.forEach((migration, index) => {
    const id = String(migration?.id ?? "");
    const number = Number(id.slice(0, 4));
    if (!/^\d{4}-[a-z0-9-]+$/.test(id) || number !== index + 1) throw new Error(`migration ${id || index} is out of order`);
    if (!Array.isArray(migration.touches) || migration.touches.length === 0 || migration.touches.some((item) => typeof item !== "string" || item === "")) {
      throw new Error(`migration ${id} does not say what it touches`);
    }
    if (typeof migration.up !== "function") throw new Error(`migration ${id} has no up`);
  });
  return migrations;
}

export async function loadMigrations(dir = DIR) {
  const names = readdirSync(dir).filter((name) => FILE.test(name)).sort();
  const migrations = [];
  for (const name of names) {
    const loaded = await import(pathToFileURL(join(dir, name)).href);
    if (loaded.id !== name.slice(0, -4)) throw new Error(`migration ${name} declares id ${loaded.id}`);
    migrations.push(loaded);
  }
  return validateMigrations(migrations);
}
