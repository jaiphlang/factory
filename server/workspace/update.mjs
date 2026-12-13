// Release-update rollback. The launcher records the previous tag and a
// backup, checks out the new tag (or, on an npm install, installs the
// verified package with the running one moved aside), and starts it. If that
// process is not healthy within the deadline, this module goes back to the
// previous version, restores the backup, and only then returns so the
// launcher can start it. A development checkout is never moved. See
// docs/updating.md.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

import { RECORD, backupDir, discard, noteRollback, restoreBackup, snapshot, writeAtomic } from "./update-backup.mjs";
export { rollbackBackupName } from "./update-backup.mjs";
import { UPDATES_DIR, asidePath, installPackage, installedVersion, putBack } from "./npm-install.mjs";
import { fetchSignedRelease } from "./signed-release.mjs";

export const UPDATE_DEADLINE_SECONDS = 120;
export const RELEASE_TAG = /^v(?:0|[1-9][0-9]{0,5})\.(?:0|[1-9][0-9]{0,5})\.(?:0|[1-9][0-9]{0,5})$/;

const PENDING = "pending-update.json";
const COMMIT = /^[0-9a-f]{40,64}$/;
const SHA512 = /^[0-9a-f]{128}$/;

function detail(error) {
  const stderr = typeof error?.stderr === "string" ? error.stderr : "";
  const text = stderr.trim() || String(error?.message ?? error);
  const line = text.split("\n").map((entry) => entry.trim()).filter(Boolean)[0] ?? "unknown error";
  return line.replace(/[\s.]+$/, "").slice(0, 180);
}

function defaultGit(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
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
  return { previous: data.previous_tag, tag: data.tag, backup, install: data.install === "npm" ? "npm" : "git" };
}

function readPending(stateDir) {
  const path = join(stateDir, PENDING);
  if (!existsSync(path)) return null;
  try {
    const data = JSON.parse(readFileSync(path, "utf8"));
    const keys = data && typeof data === "object" && !Array.isArray(data) ? Object.keys(data) : [];
    const shaped = keys.every((key) => ["tag", "commit", "package", "sha512"].includes(key)) && keys.includes("tag") && (data.commit === undefined || COMMIT.test(data.commit))
      && (data.package === undefined) === (data.sha512 === undefined) && (data.sha512 === undefined || SHA512.test(data.sha512))
      && (data.package === undefined || (data.commit === undefined && inUpdates(stateDir, data.package)));
    if (!shaped || !RELEASE_TAG.test(data.tag)) {
      discard(path);
      return { refused: "The update request is not a release tag, so this checkout was not moved." };
    }
    return { tag: data.tag, commit: data.commit, package: data.package, sha512: data.sha512 };
  } catch {
    discard(path);
    return { refused: "The update request could not be read, so this checkout was not moved." };
  }
}

// A downloaded package is only ever read from <stateDir>/updates.
function inUpdates(stateDir, file) {
  try {
    return typeof file === "string" && dirname(realpathSync(file)) === realpathSync(join(stateDir, UPDATES_DIR));
  } catch {
    return false;
  }
}

// The npm half of begin: the same backup and record, then the package in
// place of the running one. A failed install leaves the running one.
function beginNpm({ home, stateDir, tag, file, sha512, env, now, npm }) {
  discard(join(stateDir, PENDING));
  const current = `v${installedVersion(home)}`;
  let backup = "";
  try {
    if (current === tag) return { watch: false, refused: `This factory is already on ${tag}, so it was not moved.` };
    updateDeadlineSeconds(env);
    backup = snapshot({ stateDir, now });
    writeAtomic(join(stateDir, RECORD), `${JSON.stringify({ previous_tag: current, tag, backup, install: "npm" }, null, 2)}\n`);
    const aside = installPackage({ home, file, sha512, version: tag.slice(1), npm });
    return { watch: true, home, stateDir, previous: current, tag, backup, aside };
  } catch (error) {
    discard(join(stateDir, RECORD));
    if (backup) discard(backup);
    throw new Error(`The update to ${tag} did not start (${detail(error)}), so this install was not changed.`);
  } finally {
    discard(join(stateDir, UPDATES_DIR));
  }
}

// The version an npm install is on after a launcher stopped mid-update: a
// package left aside with nothing in its place goes back first.
function npmCurrent(home) {
  const aside = asidePath(home);
  if (!existsSync(home) && existsSync(aside)) putBack(home, aside);
  try {
    return `v${installedVersion(home)}`;
  } catch {
    return null;
  }
}

// The commit `tag` peels to, fetching that one tag from origin when it is
// not here yet; null when it cannot be found.
function tagCommit(home, tag, git) {
  const peel = () => git(home, ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`]);
  try {
    return peel();
  } catch {
    // Not here yet.
  }
  try {
    git(home, ["fetch", "--no-tags", "--quiet", "origin", `+refs/tags/${tag}:refs/tags/${tag}`]);
    return peel();
  } catch {
    return null;
  }
}

// The launcher checks pending-update.json again before it acts on it: the
// file is in the state directory, which an agent in host isolation can
// write, so it is trusted for nothing. With the keys of the version that is
// running, the release must be signed, a checkout request must name the
// commit its manifest names, and a package request the sha512 it names.
// Otherwise the request is dropped: { refused } with one sentence, or {}.
export async function checkPendingUpdate({ stateDir, fetch, keys, verify = fetchSignedRelease }) {
  const pending = readPending(stateDir);
  if (pending?.refused) return { refused: pending.refused };
  if (!pending?.tag) return {};
  const refuse = (why) => {
    discard(join(stateDir, PENDING));
    discard(join(stateDir, UPDATES_DIR));
    return { refused: `${why}, so this install was not moved.` };
  };
  const signed = await verify(pending.tag.slice(1), { ...(fetch ? { fetch } : {}), ...(keys ? { keys } : {}) });
  if (signed.error) return refuse(signed.error.replace(/\.$/, ""));
  if (pending.package) {
    if (pending.sha512 !== signed.manifest.npm.sha512) return refuse(`The update request names another package than the signed release ${pending.tag}`);
  } else if (pending.commit !== signed.manifest.commit) {
    return refuse(`The update request names another commit than the signed release ${pending.tag}`);
  }
  return {};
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
export function openUpdate({ home, stateDir, env, now = () => new Date(), git = defaultGit, npm }) {
  const pending = readPending(stateDir);
  if (pending?.refused) return { watch: false, refused: pending.refused };
  if (pending?.package) return beginNpm({ home, stateDir, tag: pending.tag, file: pending.package, sha512: pending.sha512, env, now, npm });
  if (pending?.tag) return begin({ home, stateDir, tag: pending.tag, commit: pending.commit, env, now, git });
  const record = readRecord(stateDir);
  if (!record) return { watch: false };
  const viaNpm = record.install === "npm";
  const current = viaNpm ? npmCurrent(home) : releaseTag(home, git);
  if (current === record.tag) {
    updateDeadlineSeconds(env);
    return { watch: true, home, stateDir, ...record, ...(viaNpm ? { aside: asidePath(home) } : {}) };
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
  home, stateDir, previous, tag, backup, aside, child, env, stopping = () => false, git = defaultGit,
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
        if (aside) discard(aside);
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
    if (aside) putBack(home, aside);
    else git(home, ["checkout", "--detach", previous]);
  } catch (error) {
    throw rollbackError(previous, backup, error);
  }
  finishRollback({ stateDir, previous, backup, now });
  return "rolled";
}
