// The agent containers' lifecycle in Docker: the labels that say which
// factory started one, stopping a replaced one once it has no live run,
// and, at start, finding those an earlier process of this factory left
// behind (index.mjs adopts the ones that still hold a run).
//
// `docker` runs one docker command: (args) => Promise<{ ok, stdout, stderr }>,
// the gate in docker-gate.mjs. Tests pass a stand-in.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { stopLine } from "../core/kill-trace.mjs";
import { NOT_RESPONDING_NOTICE } from "./docker-gate.mjs";
import { seedContainer } from "./seed.mjs";

export { ENTRYPOINT, SEED_WAIT } from "./seed.mjs";

export const PREFIX = "jaiph-factory-";
export const STATE_LABEL = "jaiph-factory.state";
export const PROCESS_LABEL = "jaiph-factory.process";
// What a local container was seeded with (seed.mjs): its seedKey.
export const SEED_LABEL = "jaiph-factory.seed";
// This process: its id and start time, so a later process that gets the
// same id is still a different owner.
export const PROCESS = `${process.pid}@${Date.now()}`;

// The `docker run` arguments that label a container as this process's.
export function labelArgs(config, owner = PROCESS) {
  return ["--label", `${STATE_LABEL}=${config.stateDir}`, "--label", `${PROCESS_LABEL}=${owner}`];
}

// Stops `name` with `docker stop`: never -f, never a signal sent here. True
// when it is stopped or already gone.
export async function stopContainer(docker, name, reason, log) {
  log(stopLine(`stopContainer (${reason})`, name));
  const result = await docker(["stop", name]);
  if (result.ok || /no such container/i.test(result.stderr)) {
    log(`stopped agent container ${name}: ${reason}`);
    return true;
  }
  log(`could not stop agent container ${name} (${reason}): ${result.stderr.trim().split("\n")[0]}; trying again later`);
  return false;
}

// The jaiph-factory-* containers labelled with this factory's state
// directory, in two lists: `orphans`, the running ones started by another
// process, [{ name, process }]; and `stale`, the Created and Exited ones a
// start left behind, [{ name }]. Unlabelled containers, and those of another
// state directory (a child factory), are in neither.
export async function listLeft(docker, config, log, owner = PROCESS) {
  const format = `{{.Names}}\t{{.Label "${STATE_LABEL}"}}\t{{.Label "${PROCESS_LABEL}"}}\t{{.State}}`;
  const listed = await docker(["ps", "-a", "--filter", `name=${PREFIX}`, "--format", format]);
  const left = { orphans: [], stale: [] };
  if (!listed.ok) {
    log(`could not list agent containers left by an earlier run: ${listed.stderr.trim().split("\n")[0]}`);
    return left;
  }
  for (const line of listed.stdout.split("\n")) {
    const [name, state, process, status] = line.split("\t");
    if (!name?.startsWith(PREFIX) || state !== config.stateDir) continue;
    if (status === "created" || status === "exited") left.stale.push({ name });
    else if (process && process !== owner) left.orphans.push({ name, process });
  }
  return left;
}

// The host port and serve token of a running container, read from Docker
// (the token is in its environment). Null when Docker cannot say. Never logged.
export async function readContainer(docker, name) {
  const result = await docker(["inspect", "--format", `{{json .NetworkSettings.Ports}}\t{{json .Config.Env}}\t{{json (index .Config.Labels "${SEED_LABEL}")}}`, name]);
  if (!result.ok) return null;
  try {
    const [ports, env, commit] = result.stdout.trim().split("\t").map((part) => JSON.parse(part));
    const port = Number(ports?.["5247/tcp"]?.[0]?.HostPort);
    const token = (env ?? []).find((entry) => entry.startsWith("JAIPH_SERVE_TOKEN="))?.slice("JAIPH_SERVE_TOKEN=".length);
    // seeded: "" for a container that mounts the clone (or predates seeding).
    return port && token ? { port, token, seeded: typeof commit === "string" ? commit : "" } : null;
  } catch {
    return null;
  }
}

// Between failed starts of one worker: 1, 2, 5, 10 and 15 min, then 15.
export const START_BACKOFF = [60000, 120000, 300000, 600000, 900000];

// Another failed start of `worker`: its next try waits longer.
export function noteFailure(worker) {
  if (worker.connector?.facts.overNetwork) return;
  worker.failures += 1;
  worker.backoffMs = START_BACKOFF[Math.min(worker.failures, START_BACKOFF.length) - 1];
}

// An agent container that did not start is removed (`docker rm -f`, its own
// timeout); only a fresh one of this start, never one holding a run. After a
// give-up Docker is also asked whether it answers at all. `error.dockerHung`
// says it does not. Returns `error`.
export async function abandonStart(worker, error, gaveUp) {
  if (worker.role !== "agent" || worker.connector?.facts.overNetwork || worker.adopted || !worker.container) return error;
  const { config } = worker;
  error.dockerHung = await worker.gate.abandon(worker.container, { gaveUp, image: config.workerImage, labels: labelArgs(config) });
  return error;
}

// Removes the Created and Exited containers a start left behind (`docker rm
// -f` on a container that is not running), stopping at the first call that
// Docker does not answer.
export async function removeStale(docker, stale, log) {
  for (const { name } of stale) {
    const removed = await docker(["rm", "-f", name]);
    log(removed.ok ? `removed agent container ${name} that never started` : `could not remove agent container ${name}: ${removed.stderr.trim().split("\n")[0]}`);
    if (removed.blocked || removed.timedOut) return;
  }
}

// Throws unless the agent worker's image is on this machine (a remote worker
// checks it on its host). Docker not answering, or no image, is a failed
// start: it backs off and says why.
export async function imageReady(workers, agent = workers.agent) {
  const { gate } = workers;
  const image = workers.config.workerImage;
  const found = await gate.call(["image", "inspect", "--format", "{{.Id}}", image]);
  if (found.timedOut) gate.markSuspect("docker image inspect");
  if (found.ok && !gate.suspect) return;
  agent.triedAt = Date.now();
  noteFailure(agent);
  agent.error = gate.suspect
    ? NOT_RESPONDING_NOTICE
    : `The worker image ${image} is not on this machine: build or pull it, or clear the worker image in Settings (factory.json "worker_image") or FACTORY_WORKER_IMAGE.`;
  throw new Error(agent.error);
}

const gitIn = (dir, args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", timeout: 20000, stdio: ["ignore", "pipe", "ignore"] });

// A checkout's commit at `ref`, or "" when git cannot say.
function headOf(dir, ref = "HEAD") {
  try {
    return gitIn(dir, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).trim();
  } catch {
    return "";
  }
}

// Whether `commit` is in the history of HEAD in `dir`.
function inHistory(dir, commit) {
  try {
    gitIn(dir, ["merge-base", "--is-ancestor", commit, "HEAD"]);
    return true;
  } catch {
    return false;
  }
}

// The clone's HEAD, and after it your branch's commit when a sync fetched one
// HEAD does not contain (refs/factory/upstream, server/factory/clone.mjs). The
// sync runs on the seeded copy, so a copy made before that fetch lacks the
// commit; naming it here moves the sync to a fresh container. Once HEAD holds
// your commit, the key is HEAD alone again.
export function cloneSeed(config) {
  const head = headOf(config.cloneDir);
  const upstream = head ? headOf(config.cloneDir, "refs/factory/upstream") : "";
  return upstream && !inHistory(config.cloneDir, upstream) ? `${head}^${upstream}` : head;
}

// The related repositories a local container is seeded with: each checkout
// under the context directory, and over it each declared sibling's landed
// snapshot (workspace/context.mjs). [{ name, dir }], by name.
export function contextEntries(config) {
  const entries = new Map();
  try {
    for (const name of readdirSync(config.contextDir ?? "")) {
      const dir = join(config.contextDir, name);
      if (statSync(dir).isDirectory()) entries.set(name, dir);
    }
  } catch {
    // No context directory: none.
  }
  for (const { name, path } of config.siblingMounts ?? []) if (existsSync(path)) entries.set(name, path);
  return [...entries].sort(([a], [b]) => a.localeCompare(b)).map(([name, dir]) => ({ name, dir }));
}

// What a local container is seeded with, as one string: the clone's commit
// (cloneSeed: with your fetched commit when HEAD lacks it), then a hash of
// each related repository's commit (a sibling's snapshot has none, so its
// time instead). It changes whenever any of them moves.
export function seedKey(config, entries = contextEntries(config)) {
  const head = cloneSeed(config);
  if (!entries.length) return head;
  const hash = createHash("sha256");
  for (const { name, dir } of entries) hash.update(`${name}\0${headOf(dir) || statSync(dir).mtimeMs}\0`);
  return `${head}+${hash.digest("hex").slice(0, 16)}`;
}

// Seeds the container `worker` is launching, in the background: its command
// waits for the seed (seed.mjs). `root` is the tree its workflows come from:
// the clone, or the last good workflows. worker.seeded records `key`, the
// seedKey (also the container's SEED_LABEL), which the connector compares
// with the current one before each run. `context`: contextEntries. A
// seed that fails is logged; the container then gives up and exits, and the
// worker's usual restart takes over.
export function seedLater(worker, root, key, context) {
  const { config, container } = worker;
  worker.seeded = key;
  const run = (args, input, timeoutMs) => worker.gate.call(args, { input, timeoutMs });
  const lastGood = root !== config.cloneDir ? root : null;
  const launched = () => Boolean(worker.child) && worker.container === container;
  seedContainer(run, container, { home: config.home, clone: config.cloneDir, lastGood, context }, { launched, gone: () => worker.container !== container || !worker.child })
    .catch((error) => worker.log(`${worker.label} ${container}: ${error.message}`));
}
