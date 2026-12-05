// The old copies a move or a database's read-in set aside (kept-in.mjs,
// move.mjs): folders under set-aside/ beside the ledger, and Postgres schemas
// renamed <schema>_<why>_<time>. Nothing removes them on its own;
// `jaiph-factory ledger set-aside` lists them and `--remove <name>` deletes
// one, once the ledger where it is now has been trusted.

import { readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

import { setAsideDir } from "./kept-in.mjs";
import { PostgresBackend } from "./postgres-backend.mjs";

function bytesIn(path) {
  const stat = statSync(path);
  if (!stat.isDirectory()) return stat.size;
  return readdirSync(path).reduce((sum, name) => sum + bytesIn(join(path, name)), 0);
}

// [{ name, kind: "files" | "postgres", where, bytes? }], oldest first. The
// Postgres schemas are listed when FACTORY_LEDGER_URL is set.
export async function listSetAside(dir, env = process.env) {
  const root = setAsideDir(dir);
  let names = [];
  try {
    names = readdirSync(root).filter((name) => statSync(join(root, name)).isDirectory()).sort();
  } catch {
    names = [];
  }
  const found = names.map((name) => ({ name, kind: "files", where: join(root, name), bytes: bytesIn(join(root, name)) }));
  if (env.FACTORY_LEDGER_URL) {
    for (const name of await PostgresBackend.setAsideSchemas(dir, env)) found.push({ name, kind: "postgres", where: `the Postgres schema ${name}` });
  }
  return found;
}

// Deletes one set-aside copy by the name listSetAside gave it. Returns what
// was deleted.
export async function removeSetAside(dir, name, env = process.env) {
  const entry = (await listSetAside(dir, env)).find((item) => item.name === name);
  if (!entry) throw new Error(`nothing set aside is called ${name}: \`jaiph-factory ledger set-aside\` lists what is`);
  if (entry.kind === "postgres") await PostgresBackend.dropSchema(env, entry.name);
  else rmSync(entry.where, { recursive: true, force: true });
  return entry.where;
}
