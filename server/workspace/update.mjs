// Release-update rollback. The launcher records the previous tag and a
// backup, checks out the new tag, and starts it. If that process is not
// healthy within the deadline, this module checks out the previous tag,
// restores the backup, and only then returns so the launcher can start the
// old version. A development checkout is never moved. See docs/updating.md.

import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";

import { csvLine } from "../core/csv.mjs";

export const UPDATE_DEADLINE_SECONDS = 120;
export const RELEASE_TAG = /^v(?:0|[1-9][0-9]{0,5})\.(?:0|[1-9][0-9]{0,5})\.(?:0|[1-9][0-9]{0,5})$/;

const PENDING = "pending-update.json";
const RECORD = "update.json";
const COMMIT = /^[0-9a-f]{40,64}$/;
const BACKUP_NAME = /^(\d+)-(\d+)-(\d{8}T\d+Z)(?:-(\d+))?$/;
const DISPATCH = ["at", "kind", "def", "run_id", "issue", "stage", "schedule", "connector", "by", "note"];

let tempSeq = 0;

function detail(error) {
  const stderr = typeof error?.stderr === "string" ? error.stderr : "";
  const text = stderr.trim() || String(error?.message ?? error);
  const line = text.split("\n").map((entry) => entry.trim()).filter(Boolean)[0] ?? "unknown error";
  return line.replace(/[\s.]+$/, "").slice(0, 180);
}

function defaultGit(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function discard(path) {
  rmSync(path, { recursive: true, force: true });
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

function stampOf(date) {
  return date.toISOString().replace(/[-:]/g, "").replace(".", "");
}

function schemaOf(stateDir) {
  try {
    const schema = JSON.parse(readFileSync(join(stateDir, "version.json"), "utf8"))?.schema_version;
    if (Number.isInteger(schema) && schema >= 0) return schema;
  } catch {
    // A ledger with no readable version is schema 0, the same as start-up.
  }
  return 0;
}

// The directory of a backup path that stays inside state/backups. A symlink
// that resolves outside, or a name this factory did not write, is refused.
function backupDir(stateDir, backup) {
  if (typeof backup !== "string" || backup === "") return null;
  let root;
  let resolved;
  try {
    root = realpathSync(join(stateDir, "backups"));
    resolved = realpathSync(backup);
  } catch {
    return null;
  }
  if (!resolved.startsWith(`${root}${sep}`)) return null;
  if (!BACKUP_NAME.test(basename(resolved))) return null;
  return resolved;
}

export function rollbackBackupName(stateDir) {
  try {
    const data = JSON.parse(readFileSync(join(stateDir, RECORD), "utf8"));
    const dir = backupDir(stateDir, data?.backup);
    return dir ? basename(dir) : null;
  } catch {
    return null;
  }
}

// A release install is a detached checkout at exactly one vX.Y.Z tag. A
// branch is a development checkout even when that commit is tagged. More
// than one release tag is not a release install: there is nothing to guess.
export function releaseTag(home, git = defaultGit) {
  try {
    if (git(home, ["rev-parse", "--is-inside-work-tree"]) !== "true") return null;
  } catch {
    return null;
  }
  try {
    if (git(home, ["symbolic-ref", "--quiet", "HEAD"])) return null;
  } catch {
    // Detached HEAD. symbolic-ref exits non-zero, which is this case.
  }
  let listed = "";
  try {
    listed = git(home, ["tag", "--points-at", "HEAD"]);
  } catch {
    return null;
  }
  const tags = listed.split("\n").map((line) => line.trim()).filter((line) => RELEASE_TAG.test(line));
  return tags.length === 1 ? tags[0] : null;
}

export function updateDeadlineSeconds(env) {
  const raw = env.FACTORY_UPDATE_DEADLINE;
  if (raw === undefined || raw === "") return UPDATE_DEADLINE_SECONDS;
  if (!/^[1-9][0-9]{0,4}$/.test(String(raw))) {
    throw new Error("FACTORY_UPDATE_DEADLINE must be a whole number of seconds from 1 to 99999.");
  }
  return Number(raw);
}

function healthUrl(env) {
  let host = env.FACTORY_HOST || "127.0.0.1";
  if (host === "0.0.0.0" || host === "::") host = "127.0.0.1";
  const port = env.FACTORY_PORT || "7433";
  return `http://${host.includes(":") ? `[${host}]` : host}:${port}/healthz`;
}

async function probe(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(1000) });
    return response.status === 200;
  } catch {
    return false;
  }
}

function snapshot({ stateDir, now }) {
  const backups = join(stateDir, "backups");
  mkdirSync(backups, { recursive: true });
  const schema = schemaOf(stateDir);
  const stamp = stampOf(now());
  let name = `${schema}-${schema}-${stamp}`;
  let extra = 2;
  while (existsSync(join(backups, name))) name = `${schema}-${schema}-${stamp}-${extra++}`;
  const dir = join(backups, name);
  mkdirSync(dir);
  const ledger = join(stateDir, "ledger");
  if (existsSync(ledger)) cpSync(ledger, join(dir, "ledger"), { recursive: true, dereference: false });
  else mkdirSync(join(dir, "ledger"));
  const stateFile = join(ledger, "state.json");
  if (existsSync(stateFile)) cpSync(stateFile, join(dir, "state.json"));
  const version = join(stateDir, "version.json");
  if (existsSync(version)) cpSync(version, join(dir, "version.json"));
  const factoryJson = join(stateDir, "clone", ".jaiph", "factory", "factory.json");
  if (existsSync(factoryJson)) cpSync(factoryJson, join(dir, "factory.json"));
  return realpathSync(dir);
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
    discard(temp);
    throw error;
  }
  discard(aside);
}

function restoreFile(dest, src) {
  if (existsSync(src)) writeAtomic(dest, readFileSync(src));
  else if (existsSync(dest)) rmSync(dest);
}

// Copies the backup back. Reads it and writes elsewhere; the backup is not modified.
function restoreBackup(stateDir, backup) {
  const dir = backupDir(stateDir, backup);
  if (!dir) throw new Error("the backup path is not a snapshot in the state directory");
  replaceDir(join(stateDir, "ledger"), join(dir, "ledger"));
  const stateFile = join(dir, "state.json");
  if (existsSync(stateFile)) writeAtomic(join(stateDir, "ledger", "state.json"), readFileSync(stateFile));
  restoreFile(join(stateDir, "version.json"), join(dir, "version.json"));
  restoreFile(join(stateDir, "clone", ".jaiph", "factory", "factory.json"), join(dir, "factory.json"));
}

// Whether the ledger is kept in files (ledger/kept-in.mjs owns the record;
// this layer reads it by path). A ledger in a database has no dispatch.csv.
function ledgerInFiles(stateDir) {
  const ledger = join(stateDir, "ledger");
  try {
    return JSON.parse(readFileSync(join(ledger, "kept-in.json"), "utf8")).backend === "files";
  } catch {
    return !existsSync(join(ledger, "ledger.db"));
  }
}

// Activity's note of the rollback, for a ledger kept in files. In a database
// the launcher's own output is the record.
function noteRollback(stateDir, tag, now) {
  if (!ledgerInFiles(stateDir)) return;
  const file = join(stateDir, "ledger", "dispatch.csv");
  if (!existsSync(file)) writeFileSync(file, csvLine(DISPATCH));
  const note = `rolled back to ${tag} and restored the backup`;
  appendFileSync(file, csvLine([now().toISOString(), "control", "", "", "", "", "", "", "factory", note]));
}

function rollbackError(previous, backup, error) {
  return new Error(`Rolling back to ${previous} failed (${detail(error)}), so the factory stopped and the backup at ${backup} was left untouched.`);
}

function finishRollback({ stateDir, previous, backup, now }) {
  try {
    restoreBackup(stateDir, backup);
    noteRollback(stateDir, previous, now);
    discard(join(stateDir, RECORD));
  } catch (error) {
    throw rollbackError(previous, backup, error);
  }
}

function readRecord(stateDir) {
  let data;
  try {
    data = JSON.parse(readFileSync(join(stateDir, RECORD), "utf8"));
  } catch {
    return null;
  }
  if (!RELEASE_TAG.test(data?.previous_tag) || !RELEASE_TAG.test(data?.tag)) return null;
  const backup = backupDir(stateDir, data.backup);
  if (!backup) return null;
  return { previous: data.previous_tag, tag: data.tag, backup };
}

function readPending(stateDir) {
  const path = join(stateDir, PENDING);
  if (!existsSync(path)) return null;
  try {
    const data = JSON.parse(readFileSync(path, "utf8"));
    const keys = data && typeof data === "object" && !Array.isArray(data) ? Object.keys(data) : [];
    const shaped = keys.every((key) => key === "tag" || key === "commit") && keys.includes("tag") && (data.commit === undefined || COMMIT.test(data.commit));
    if (!shaped || !RELEASE_TAG.test(data.tag)) {
      discard(path);
      return { refused: "The update request is not a release tag, so this checkout was not moved." };
    }
    return { tag: data.tag, commit: data.commit };
  } catch {
    discard(path);
    return { refused: "The update request could not be read, so this checkout was not moved." };
  }
}

function tagCommit(home, tag, git) {
  try {
    return git(home, ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`]);
  } catch {
    return null;
  }
}

function headIs(home, commit, git) {
  try {
    return git(home, ["rev-parse", "HEAD"]) === commit;
  } catch {
    return false;
  }
}

function begin({ home, stateDir, tag, commit, env, now, git }) {
  const current = releaseTag(home, git);
  if (!current) {
    discard(join(stateDir, PENDING));
    return { watch: false, refused: `This is a development checkout, so it was not moved to ${tag}.` };
  }
  if (current === tag) {
    discard(join(stateDir, PENDING));
    return { watch: false, refused: `This factory is already on ${tag}, so it was not moved.` };
  }
  updateDeadlineSeconds(env);
  // A verified commit: the tag must still be on it before anything moves.
  if (commit && tagCommit(home, tag, git) !== commit) {
    discard(join(stateDir, PENDING));
    return { watch: false, refused: `${tag} no longer points at the commit that was verified, so this checkout was not moved.` };
  }
  let backup = "";
  try {
    backup = snapshot({ stateDir, now });
    writeAtomic(join(stateDir, RECORD), `${JSON.stringify({ previous_tag: current, tag, backup }, null, 2)}\n`);
  } catch (error) {
    if (backup) discard(backup);
    discard(join(stateDir, RECORD));
    throw new Error(`The update to ${tag} did not start (${detail(error)}), so this checkout was not moved.`);
  }
  discard(join(stateDir, PENDING));
  try {
    git(home, ["checkout", "--detach", commit ?? tag]);
  } catch (error) {
    discard(join(stateDir, RECORD));
    discard(backup);
    throw new Error(`The update to ${tag} did not start (${detail(error)}), so this checkout was not moved.`);
  }
  if (commit && !(headIs(home, commit, git) && tagCommit(home, tag, git) === commit)) {
    discard(join(stateDir, RECORD));
    discard(backup);
    try {
      git(home, ["checkout", "--detach", current]);
    } catch (error) {
      throw new Error(`The update to ${tag} was refused after the checkout (${detail(error)}), and ${current} could not be restored.`);
    }
    return { watch: false, refused: `After the checkout this factory is not on the commit that was verified for ${tag}, so it went back to ${current}.` };
  }
  return { watch: true, home, stateDir, previous: current, tag, backup };
}

// Reads a pending update, or finishes a rollback the last process did not.
// Nothing is checked out unless this is a release install with a pending tag.
export function openUpdate({ home, stateDir, env, now = () => new Date(), git = defaultGit }) {
  const pending = readPending(stateDir);
  if (pending?.refused) return { watch: false, refused: pending.refused };
  if (pending?.tag) return begin({ home, stateDir, tag: pending.tag, commit: pending.commit, env, now, git });
  const record = readRecord(stateDir);
  if (!record) return { watch: false };
  const current = releaseTag(home, git);
  if (current === record.tag) {
    updateDeadlineSeconds(env);
    return { watch: true, home, stateDir, ...record };
  }
  if (current === record.previous) {
    finishRollback({ stateDir, previous: record.previous, backup: record.backup, now });
    return { watch: false, restored: true };
  }
  return { watch: false };
}

async function stopChild(child, sleep, nowMs) {
  if (child.exitCode !== null || child.signalCode) return;
  const wait = async (ms) => {
    const until = nowMs() + ms;
    while (child.exitCode === null && !child.signalCode && nowMs() < until) await sleep(50);
  };
  child.kill("SIGTERM");
  await wait(5000);
  if (child.exitCode === null && !child.signalCode) {
    child.kill("SIGKILL");
    await wait(2000);
  }
  if (child.exitCode === null && !child.signalCode) throw new Error("the new factory did not stop");
}

// Waits for /healthz. Returns "kept", "rolled" or "stopped". Throws one
// sentence when the rollback itself fails; the backup is left as it was.
export async function settleUpdate({
  home, stateDir, previous, tag, backup, child, env, stopping = () => false, git = defaultGit,
  now = () => new Date(), nowMs = () => Date.now(),
  sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
  healthy,
}) {
  const deadline = nowMs() + updateDeadlineSeconds(env) * 1000;
  const check = healthy ?? (() => probe(healthUrl(env)));
  for (;;) {
    if (stopping()) return "stopped";
    if (child.exitCode !== null || child.signalCode) break;
    try {
      if (await check()) {
        discard(join(stateDir, RECORD));
        return "kept";
      }
    } catch {
      // A failed health check is not healthy. The deadline still applies.
    }
    if (nowMs() >= deadline) break;
    await sleep(Math.min(200, Math.max(0, deadline - nowMs())));
  }
  if (stopping()) return "stopped";
  try {
    await stopChild(child, sleep, nowMs);
  } catch (error) {
    throw rollbackError(previous, backup, error);
  }
  if (stopping()) return "stopped";
  try {
    git(home, ["checkout", "--detach", previous]);
  } catch (error) {
    throw rollbackError(previous, backup, error);
  }
  finishRollback({ stateDir, previous, backup, now });
  return "rolled";
}
