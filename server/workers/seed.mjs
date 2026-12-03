// A local agent container gets the files it reads by being seeded, not by
// bind mounts: a hung Docker file share must not freeze the factory, and a
// worker started anywhere else (a host over ssh, a sandbox service) has no
// shared disk at all (docs/sandboxing.md).
//
// The container starts with SEED_WAIT in place of the entrypoint. Right after
// `docker run`, seedContainer puts in, as root:
//   - the factory's own files (FACTORY_FILES) at /inputs/factory, a tmpfs;
//   - the factory's clone at /repo, a volume of the container;
//   - the last good workflows at /last-good when the worker serves them;
//   - each related repository (and declared sibling's landed snapshot) at
//     /context/<name>, a volume;
// and makes /scratch, the container's own volume, writable for agents.
// seals them (read-only for the agent user) and writes READY. SEED_WAIT then
// runs the factory's entrypoint from /inputs/factory. What was seeded is the
// container's seed key (containers.mjs seedKey: the clone's commit and the
// related repositories' commits): when it moves, the connector starts a fresh
// container (connector.mjs), so /repo and /context never change under a run.
//
// `run(args, input, timeoutMs)` is one docker command => Promise<{ ok,
// stdout, stderr }>. `input` is a readable stream for its stdin.

import { spawn } from "node:child_process";

// Paths under the installation, as the flows find them beside the contract.
export const FACTORY_FILES = [
  "contract.json", "docker/worker-entrypoint.sh", "demo",
  "server/workspace/affected-tests.mjs",
  "server/factory/improvement-digest.mjs", "server/factory/improvement-journals.mjs",
  "server/core/redact.mjs", "server/core/csv.mjs",
];
export const READY = "/inputs/.ready";
// The names ContextRepos accepts (workspace/context.mjs).
const CONTEXT_NAME = /^[a-z0-9][a-z0-9_-]{0,40}$/;
// A large clone takes a while to copy; the launch gives up after 120 s anyway.
const TAR_TIMEOUT_MS = 10 * 60000;
export const ENTRYPOINT = "/inputs/factory/docker/worker-entrypoint.sh";

// The container's command: wait for the seed, then the real entrypoint.
export const SEED_WAIT = [
  "i=0",
  `until [ -f ${READY} ]; do`,
  "  i=$((i+1))",
  `  if [ "$i" -gt 1200 ]; then echo "worker: the factory never put this container's files in (${READY} is missing after 120 s)" >&2; exit 1; fi`,
  "  sleep 0.1",
  "done",
  `exec ${ENTRYPOINT}`,
].join("\n");

// Runs as root after the tars. The container drops every capability, so
// root changes only what it owns, which is everything it extracted.
const SEAL = `set -e
chmod -R a-w /inputs/factory
find /inputs/factory -type d -exec chmod a+rx {} +
chmod a+rx ${ENTRYPOINT} /inputs/factory/demo/fake-agent /inputs/factory/demo/fake-usage
chmod -R go-w /repo
if [ -d /last-good ] && [ -n "$(ls -A /last-good)" ]; then chmod -R go-w /last-good; fi
if [ -n "$(ls -A /context)" ]; then chmod -R go-w /context; fi
chmod 1777 /scratch
`;

// Written last, once the guard passed: SEED_WAIT starts the entrypoint on it.
const MARK_READY = `: > ${READY} && chmod 444 ${READY}`;

// The agent user can read every seeded file and write none of them.
const GUARD = `
test -r /inputs/factory/contract.json || exit 1
test -d /repo/.git || exit 1
touch /repo/.probe 2>/dev/null && exit 1
touch /inputs/factory/.probe 2>/dev/null && exit 1
touch /context/.probe 2>/dev/null && exit 1
touch /scratch/.probe || exit 1
rm -f /scratch/.probe
echo x >> /inputs/factory/contract.json 2>/dev/null && exit 1
exit 0
`;

async function waitRunning(run, container, { timeoutMs, gone, pause }) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    if (gone()) throw new Error("the container stopped before it was seeded");
    const state = await run(["inspect", "-f", "{{.State.Running}}", container]);
    if (state.ok && state.stdout.trim() === "true") return;
    if (Date.now() >= until) throw new Error(`the container was not running within ${Math.round(timeoutMs / 1000)} s`);
    await pause(100);
  }
}

// tar `files` (paths under `dir`) into `target` in the container, as root.
async function tarInto(run, container, dir, files, target) {
  const prep = await run(["exec", "-u", "0", container, "mkdir", "-p", target]);
  if (!prep.ok) throw new Error(`${target} could not be made: ${prep.stderr.trim().split("\n")[0]}`);
  // Started only now, right before its reader: what tar writes while nothing
  // reads its stdout is lost.
  const tar = spawn("tar", ["-cf", "-", "-C", dir, ...files], { stdio: ["ignore", "pipe", "pipe"] });
  let err = "";
  tar.stderr.on("data", (chunk) => { if (err.length < 2000) err += chunk; });
  const packed = new Promise((done) => {
    tar.on("error", (error) => done(error.message));
    tar.on("close", (code) => done(code === 0 ? "" : err.trim() || `tar exited ${code}`));
  });
  const extracted = run(["exec", "-i", "-u", "0", container, "tar", "-x", "--no-same-owner", "-C", target], tar.stdout, TAR_TIMEOUT_MS);
  const [result, packError] = await Promise.all([extracted, packed]);
  if (packError) throw new Error(`${dir} could not be packed: ${packError}`);
  if (!result.ok) throw new Error(`${target} could not be filled: ${result.stderr.trim().split("\n")[0]}`);
}

// Seeds `container` and checks the agent user cannot change what was put in.
// `home`: the installation; `clone`: the factory's clone; `lastGood`: the last
// good workflows, or null; `context`: [{ name, dir }], the related
// repositories. `launched()`: true once its `docker run` client
// exists; a command built and never run is never seeded (resolves false).
// `gone()`: true once that client ended. Resolves true when seeded.
export async function seedContainer(run, container, { home, clone, lastGood = null, context = [] }, { timeoutMs = 60000, launched = () => true, gone = () => false, pause = (ms) => new Promise((done) => setTimeout(done, ms).unref?.()) } = {}) {
  // Worker.launch spawns `docker run` right after the command is built, in
  // the same chain of promises: by the next turn it exists, or it never will.
  await new Promise((done) => setImmediate(done));
  if (!launched()) return false;
  await waitRunning(run, container, { timeoutMs, gone, pause });
  await tarInto(run, container, home, FACTORY_FILES, "/inputs/factory");
  await tarInto(run, container, clone, ["."], "/repo");
  if (lastGood) await tarInto(run, container, lastGood, ["."], "/last-good");
  for (const { name, dir } of context) {
    if (!CONTEXT_NAME.test(name)) throw new Error(`"${name}" is not a related repository name`);
    await tarInto(run, container, dir, ["."], `/context/${name}`);
  }
  const sealed = await run(["exec", "-u", "0", container, "sh", "-c", SEAL]);
  if (!sealed.ok) throw new Error(`the seeded files could not be sealed: ${sealed.stderr.trim().split("\n")[0]}`);
  const guard = await run(["exec", container, "sh", "-c", GUARD]);
  if (!guard.ok) throw new Error("the seeded files are writable by the agent user, so the worker was not started");
  const ready = await run(["exec", "-u", "0", container, "sh", "-c", MARK_READY]);
  if (!ready.ok) throw new Error(`the container could not be marked ready: ${ready.stderr.trim().split("\n")[0]}`);
  return true;
}
