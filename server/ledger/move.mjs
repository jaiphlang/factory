// Moves a ledger from the backend that holds it to another: files, SQLite or
// Postgres, either way (docs/ledger.md#moving-a-ledger-between-backends).
// `jaiph-factory ledger move --to <backend>` runs it while the factory is
// stopped: a ledger a process has open (in-use.mjs), or a Postgres schema a
// factory is still connected to, is refused.
//
// Nothing is deleted. Whatever the target already held (an old ledger.db, a
// Postgres schema) is set aside first. The copy is read back and compared
// with the source; only then does kept-in.json name the target, and the
// source is set aside too, so the folder holds one ledger and no tool reads a
// stale one. A move that fails part way leaves the record on the source, so
// the factory starts as before.

import { join } from "node:path";

import { CURRENT_SCHEMA, FileBackend, inspectLedger } from "./file-backend.mjs";
import { IN_USE, ledgerUser } from "./in-use.mjs";
import { FILES, keptIn, recordKeptIn, setAsideFiles, SQLITE_FILES, stampOf } from "./kept-in.mjs";
import { PostgresBackend, schemaName } from "./postgres-backend.mjs";
import { SqliteBackend } from "./sqlite-backend.mjs";

export { keptIn };

const BACKENDS = ["files", "sqlite", "postgres"];
const LOGS = ["history", "runs", "dispatch"];

function record(dir, backend, env) {
  return backend === "postgres" ? { backend, schema: schemaName(dir, env) } : { backend };
}

// Opens a backend as it is, never reading the folder's files into it.
async function open(dir, backend, env) {
  if (backend === "files") return new FileBackend(dir);
  if (backend === "sqlite") return new SqliteBackend(dir, { noImport: true });
  return PostgresBackend.open(dir, { env, noImport: true });
}

// Sets aside what a backend holds for this folder: its files, or its
// Postgres schema renamed to <schema>_<why>_<time>.
async function setAside(dir, backend, env, stamp, why) {
  if (backend === "postgres") {
    const schema = await PostgresBackend.setAside(dir, env, `${why}_${stamp}`);
    return schema ? `the Postgres schema ${schema}` : "";
  }
  return setAsideFiles(dir, backend === "files" ? FILES : SQLITE_FILES, `${stamp}-${backend}-${why}`);
}

async function copy(source, target) {
  const loaded = await source.load();
  for (const issue of loaded.issues) await target.writeIssue({ ...issue, history: [], runs: [] });
  for (const name of LOGS) await target.appendRows(name, loaded[name]);
  if (loaded.state) await target.writeState(loaded.state);
  const patches = {};
  for (const issue of loaded.issues) {
    const text = await source.readPatch(issue.id);
    if (text === null) continue;
    patches[issue.id] = text;
    await target.putPatch(issue.id, text);
  }
  const attachments = {};
  for (const name of await source.attachmentNames()) {
    const bytes = await source.readAttachment(name);
    attachments[name] = bytes.length;
    await target.putAttachment(name, bytes);
  }
  return { ...loaded, patches, attachments };
}

// JSON with its keys sorted, so two copies compare by value. A field that is
// empty (null, "" or missing) compares as missing: an issue file writes every
// field the format knows, empty or not, and leaves out an empty severity, as
// it does on every write the factory makes. An old issue's severity is not
// compared either: the store drops it at load (remapSeverity), and an issue
// file no longer writes it.
const empty = (value) => value === null || value === undefined || value === "";
const IGNORED = new Set(["severity"]);

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).filter((key) => !empty(value[key]) && !IGNORED.has(key)).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}

const same = (one, two) => JSON.stringify(canonical(one)) === JSON.stringify(canonical(two));

async function verify(target, copied) {
  const read = await target.load();
  const differs = [];
  const byId = new Map(read.issues.map((issue) => [issue.id, issue]));
  if (read.issues.length !== copied.issues.length) differs.push(`${read.issues.length} issues, not ${copied.issues.length}`);
  for (const issue of copied.issues) if (!same(byId.get(issue.id), issue)) differs.push(`issue ${issue.id}`);
  for (const name of LOGS) if (!same(read[name], copied[name])) differs.push(`the ${name} log`);
  if (!same(read.state, copied.state)) differs.push("the machine state");
  for (const [id, text] of Object.entries(copied.patches)) if ((await target.readPatch(id)) !== text) differs.push(`the patch of ${id}`);
  for (const [name, size] of Object.entries(copied.attachments)) if ((await target.readAttachment(name))?.length !== size) differs.push(`attachment ${name}`);
  if (differs.length) throw new Error(`the copy does not read back as the source: ${differs.slice(0, 5).join(", ")}${differs.length > 5 ? ", …" : ""}`);
}

const close = async (backend) => backend?.close?.();

async function refuseInUse(dir, postgres, env) {
  const user = ledgerUser(dir);
  if (user) throw new Error(`the ledger is open in process ${user.pid}${user.elsewhere ? ` on ${user.host}` : ""} since ${user.since}: stop the factory first; if no factory is running, delete ${join(dir, IN_USE)}`);
  if (!postgres || !env.FACTORY_LEDGER_URL) return;
  // A factory just stopped may take a moment to leave the server.
  let sessions = await PostgresBackend.otherSessions(dir, env);
  for (let tries = 0; sessions && tries < 10; tries += 1) {
    await new Promise((done) => setTimeout(done, 300));
    sessions = await PostgresBackend.otherSessions(dir, env);
  }
  if (sessions) throw new Error(`a factory is still connected to the Postgres schema ${schemaName(dir, env)} (${sessions} connection${sessions === 1 ? "" : "s"}): stop it first`);
}

// Returns { from, to, aside, left, issues, rows } for the launcher to report:
// `aside` is where the target's old contents went, `left` the source's.
export async function moveLedger(dir, { to, env = process.env, now = () => new Date(), opener = open } = {}) {
  if (!BACKENDS.includes(to)) throw new Error(`--to must be one of ${BACKENDS.join(", ")}`);
  const kept = keptIn(dir);
  if (kept.backend === to) throw new Error(`the ledger is already kept in ${to}`);
  await refuseInUse(dir, [kept.backend, to].includes("postgres"), env);
  const found = inspectLedger(dir);
  if (found.error) throw new Error(found.error);
  if (found.schema !== CURRENT_SCHEMA && !found.fresh) throw new Error(`the ledger is at schema ${found.schema}, not ${CURRENT_SCHEMA}: start the factory once to migrate it, then move it`);
  if (kept.backend === "postgres" && kept.schema && kept.schema !== schemaName(dir, env)) {
    throw new Error(`the ledger is kept in the Postgres schema ${kept.schema}, but FACTORY_LEDGER_SCHEMA names ${schemaName(dir, env)}`);
  }
  // Pin the source before touching anything, so a move that fails part way
  // cannot leave the folder looking as if the target held the ledger.
  if (!kept.recorded) recordKeptIn(dir, record(dir, kept.backend, env));
  const stamp = stampOf(now());
  let source;
  let target;
  let moved;
  try {
    source = await opener(dir, kept.backend, env);
    const aside = await setAside(dir, to, env, stamp, "before");
    target = await opener(dir, to, env);
    const copied = await copy(source, target);
    await verify(target, copied);
    recordKeptIn(dir, record(dir, to, env));
    moved = { from: kept.backend, to, aside, issues: copied.issues.length, rows: LOGS.reduce((sum, name) => sum + copied[name].length, 0) };
  } finally {
    await close(source);
    await close(target);
  }
  // The move is done; a source that cannot be set aside is reported, and the
  // record keeps the factory off it.
  try {
    moved.left = await setAside(dir, moved.from, env, stamp, "moved");
  } catch (error) {
    moved.left = `not set aside (${error.message}); kept-in.json keeps the factory off it`;
  }
  return moved;
}
