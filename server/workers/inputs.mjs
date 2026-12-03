// Handoff files go into the worker before a run and leave when it ends.
// They are not bind-mounted: a hung file share must not freeze the factory.
// Docker puts them at /inputs/<name> as root and mirrors the handoff name to
// /handoff, the path workflows already read. A process copies a read-only
// tree; ssh sends a tar the way the mirror does (remote-home.mjs).
// The container drops every capability, so root cannot unlink a directory
// sealed mode 555 until owner write is restored. A replace or remove does
// that, then the put seals the tree again. An overlay put (another run
// already holds the handoff) restores owner write, adds files, deletes
// nothing, and seals again.

import { spawn } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const NAME = /^[A-Za-z0-9._-]{1,64}$/;

export function checkName(name) {
  if (typeof name !== "string" || !NAME.test(name)) throw new Error(`Cannot put files under "${name}".`);
  return name;
}

// A replace clears the previous copy so the tar lands in an empty directory.
// An overlay keeps every file already there. chmod before rm: with
// --cap-drop ALL, root has no CAP_DAC_OVERRIDE.
export const PREP = `set -e
name=$1
mode=$2
if [ -d "/inputs/$name" ]; then chmod -R u+w "/inputs/$name"; fi
if [ "$mode" != overlay ]; then rm -rf "/inputs/$name"; fi
mkdir -p "/inputs/$name"
if [ "$name" = handoff ] && [ -d /handoff ]; then chmod -R u+w /handoff; fi
`;

// Root owns the tree and nobody can write it. The handoff name is also
// what workflows read at /handoff, so that tree is the same bytes. The copy
// happens before the seal, while both trees are still writable: an overlay
// copies onto the files already there and does not delete them.
export const SEAL = `set -e
name=$1
mode=$2
root=/inputs/$name
chown -R 0:0 "$root"
echo sealed > "$root/.sealed"
chown 0:0 "$root/.sealed"
uid=$(stat -c %u "$root" 2>/dev/null || stat -f %u "$root")
test "$uid" = 0
if [ "$name" = handoff ]; then
  chmod -R u+w /handoff
  if [ "$mode" != overlay ]; then
    find /handoff -mindepth 1 -maxdepth 1 -exec rm -rf {} +
  fi
  cp -a "$root"/. /handoff/
  chown -R 0:0 /handoff
fi
chmod -R a-w "$root"
find "$root" -type d -exec chmod a+rx {} +
if [ "$name" = handoff ]; then
  chmod -R a-w /handoff
  find /handoff -type d -exec chmod a+rx {} +
fi
`;

// Runs as the agent user. A write or a delete that succeeds is a failure.
export const GUARD = `
d=$1
test -d "$d" || exit 1
test -f "$d/.sealed" || exit 1
echo x >> "$d/.sealed" 2>/dev/null || true
test "$(cat "$d/.sealed")" = sealed || exit 1
rm -f "$d/.sealed" 2>/dev/null || true
test -f "$d/.sealed" || exit 1
touch "$d/probe" 2>/dev/null || true
test ! -e "$d/probe" || exit 1
if [ "$2" = handoff ]; then
  test -f /handoff/.sealed || exit 1
  echo x >> /handoff/.sealed 2>/dev/null || true
  test "$(cat /handoff/.sealed)" = sealed || exit 1
  rm -f /handoff/.sealed 2>/dev/null || true
  test -f /handoff/.sealed || exit 1
  touch /handoff/probe 2>/dev/null || true
  test ! -e /handoff/probe || exit 1
fi
exit 0
`;

export const DROP = `set -e
name=$1
if [ -d "/inputs/$name" ]; then chmod -R u+w "/inputs/$name"; fi
rm -rf "/inputs/$name"
if [ "$name" = handoff ] && [ -d /handoff ]; then
  chmod -R u+w /handoff
  find /handoff -mindepth 1 -maxdepth 1 -exec rm -rf {} +
  chmod a-w /handoff
  chmod a+rx /handoff
fi
`;

function failed(what, result) {
  const why = String(result?.stderr ?? "").trim().split("\n").find(Boolean) || "it failed";
  return new Error(`The handoff files could not be ${what}: ${why}.`);
}

// `run(args, input)` is one docker exec. `input` is a tar stream for the extract.
// mode "overlay" adds files to a tree another run is reading; "replace" (the
// default) deletes that tree first.
export async function putContainer(run, container, name, dir, mode = "replace") {
  const safe = checkName(name);
  const how = mode === "overlay" ? "overlay" : "replace";
  if (!container) throw new Error("The handoff files could not be put in: the worker has no container.");
  const prep = await run(["exec", "-u", "0", container, "sh", "-c", PREP, "prep", safe, how]);
  if (!prep.ok) throw failed("put in", prep);
  if (existsSync(dir)) {
    const tar = spawn("tar", ["-cf", "-", "-C", dir, "."], { stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    tar.stderr.on("data", (chunk) => { if (err.length < 2000) err += chunk; });
    const tarDone = new Promise((resolve) => {
      tar.on("error", (error) => resolve(error));
      tar.on("close", (code) => resolve(code === 0 ? null : new Error(err.trim() || `tar exited ${code}`)));
    });
    const extracted = run(["exec", "-i", "-u", "0", container, "tar", "-x", "--no-same-owner", "-C", `/inputs/${safe}`], tar.stdout);
    const [result, tarError] = await Promise.all([extracted, tarDone]);
    if (tarError) throw new Error(`The handoff files could not be put in: ${tarError.message}`);
    if (!result.ok) throw failed("put in", result);
  }
  const sealed = await run(["exec", "-u", "0", container, "sh", "-c", SEAL, "seal", safe, how]);
  if (!sealed.ok) throw failed("put in", sealed);
  const guard = await run(["exec", container, "sh", "-c", GUARD, "guard", `/inputs/${safe}`, safe]);
  if (!guard.ok) throw new Error("The handoff files are writable by the agent, so they were not left in the worker.");
}

export async function dropContainer(run, container, name) {
  const safe = checkName(name);
  if (!container) return;
  const result = await run(["exec", "-u", "0", container, "sh", "-c", DROP, "drop", safe]);
  if (!result.ok) throw failed("removed", result);
}

// ssh of a docker exec. A tar stream uses the piped client (sshStream).
export function sshRunner(worker) {
  return (args, input) => (input ? pipeSsh(worker, ["docker", ...args], input) : worker.ssh(["docker", ...args]));
}

function pipeSsh(worker, args, stream) {
  return new Promise((resolve) => {
    const remote = worker.sshStream(args);
    let text = "";
    remote.stderr?.on("data", (chunk) => { if (text.length < 2000) text += chunk; });
    remote.on("error", (error) => resolve({ ok: false, stdout: "", stderr: error.message }));
    remote.on("exit", (code) => resolve({ ok: code === 0, stdout: "", stderr: text || (code === 0 ? "" : `exited with code ${code}`) }));
    remote.stdin.on("error", () => {});
    stream.on("error", () => {});
    stream.pipe(remote.stdin);
  });
}

function sshTarget(worker, name) {
  if (!worker.base) throw new Error("The handoff files could not be put in: the host's directory is not ready.");
  return name === "handoff" ? `${worker.base}/handoff` : `${worker.base}/inputs/${name}`;
}

// A process on the host: the directory path() already returns, made read-only.
export async function putSshDir(worker, name, dir, mode = "replace") {
  const target = sshTarget(worker, checkName(name));
  const how = mode === "overlay" ? "overlay" : "replace";
  if (!existsSync(dir)) {
    if (how === "overlay") return;
    const made = await worker.ssh(["sh", "-c", 'mkdir -p "$1" && chmod a-w "$1"', "put", target]);
    if (!made.ok) throw failed("put in", made);
    return;
  }
  await worker.copy(dir, target, how);
  if (how !== "overlay") return;
  // The copy script seals a replace and leaves an overlay writable.
  const sealed = await worker.ssh(["sh", "-c", 'chmod -R a-w "$1" && find "$1" -type d -exec chmod a+rx {} +', "seal", target]);
  if (!sealed.ok) throw failed("put in", sealed);
}

export async function dropSshDir(worker, name) {
  const target = sshTarget(worker, checkName(name));
  const result = await worker.ssh(["rm", "-rf", target]);
  if (!result.ok) throw failed("removed", result);
}

export function localInput(config, name) {
  return join(config.stateDir, "inputs", checkName(name));
}

// A local process has no other user to own the files. The mode is what
// stops a write; the source directory is left as the factory wrote it.
// The previous copy is made writable first, or rm cannot enter it. An
// overlay adds files over the sealed tree and does not delete one the
// source no longer has.
export function copyReadOnly(source, dest, mode = "replace") {
  const overlay = mode === "overlay";
  unseal(dest);
  if (!overlay) rmSync(dest, { recursive: true, force: true });
  if (existsSync(source)) cpSync(source, dest, { recursive: true, force: true });
  else if (!existsSync(dest)) mkdirSync(dest, { recursive: true });
  sealTree(dest);
}

function unseal(dir) {
  if (!existsSync(dir)) return;
  const stat = lstatSync(dir);
  if (stat.isSymbolicLink()) return;
  if (!stat.isDirectory()) {
    chmodSync(dir, stat.mode | 0o200);
    return;
  }
  chmodSync(dir, 0o755);
  for (const name of readdirSync(dir)) unseal(join(dir, name));
}

function sealTree(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) sealTree(path);
    else chmodSync(path, stat.mode & ~0o222);
  }
  chmodSync(dir, 0o555);
}

export function removeLocal(config, name) {
  const dest = localInput(config, name);
  unseal(dest);
  rmSync(dest, { recursive: true, force: true });
}

// Host isolation keeps this copy on disk, mode 0555. Stop kills the run
// without settling it, so releaseRun never removes the copy, and the owner
// cannot delete the state directory. Docker's copy lives in the container;
// a stop that lets that container keep running must leave the copy there.
export function dropLocalInputs(workers) {
  if (workers.config.isolation === "docker") return;
  try {
    removeLocal(workers.config, "handoff");
  } catch (error) {
    workers.log?.(`handoff files could not be removed: ${error.message}`);
  }
}

// One put per run that needs the files. The first replaces the tree. A run
// that starts while another holds it overlays, so the first keeps its files
// and the new ones appear. remove only when the last such run has ended.
// Puts on one worker run one at a time, so an overlay does not land inside
// a replace. A local container is named before it listens. With no name,
// put fails and the run does not start: there is nowhere to put the files.
export async function holdInput(workers, worker) {
  const holds = workers.inputHolds ??= new Map();
  const mode = (holds.get(worker) ?? 0) > 0 ? "overlay" : "replace";
  holds.set(worker, (holds.get(worker) ?? 0) + 1);
  try {
    await queueInput(workers, worker, () => worker.connector.put("handoff", workers.config.handoffDir, mode));
  } catch (error) {
    const left = (holds.get(worker) ?? 1) - 1;
    if (left > 0) holds.set(worker, left);
    else holds.delete(worker);
    throw error;
  }
}

function queueInput(workers, worker, task) {
  const chains = workers.inputChains ??= new Map();
  const next = (chains.get(worker) ?? Promise.resolve()).then(task, task);
  chains.set(worker, next.then(() => {}, () => {}));
  return next;
}

export function trackInput(workers, worker, runId) {
  (workers.inputRuns ??= new Map()).set(runId, worker);
}

export async function releaseInput(workers, worker) {
  const holds = workers.inputHolds ??= new Map();
  const left = (holds.get(worker) ?? 1) - 1;
  if (left > 0) {
    holds.set(worker, left);
    return;
  }
  holds.delete(worker);
  await queueInput(workers, worker, () => worker.connector.remove("handoff"));
}

export function releaseTracked(workers, runId) {
  const worker = workers.inputRuns?.get(runId);
  if (!worker) return Promise.resolve();
  workers.inputRuns.delete(runId);
  return releaseInput(workers, worker).catch((error) => {
    workers.log?.(`handoff files could not be removed: ${error.message}`);
  });
}
