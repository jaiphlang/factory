// The agent containers' lifecycle in Docker: the labels that say which
// factory started one, stopping a replaced one once it has no live run,
// and, at start, finding those an earlier process of this factory left
// behind (index.mjs adopts the ones that still hold a run).
//
// `docker` runs one docker command: (args) => Promise<{ ok, stdout, stderr }>,
// the gate in docker-gate.mjs. Tests pass a stand-in.

import { stopLine } from "../core/kill-trace.mjs";
import { NOT_RESPONDING_NOTICE } from "./docker-gate.mjs";

export const PREFIX = "jaiph-factory-";
export const STATE_LABEL = "jaiph-factory.state";
export const PROCESS_LABEL = "jaiph-factory.process";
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
  const result = await docker(["inspect", "--format", "{{json .NetworkSettings.Ports}}\t{{json .Config.Env}}", name]);
  if (!result.ok) return null;
  try {
    const [ports, env] = result.stdout.trim().split("\t").map((part) => JSON.parse(part));
    const port = Number(ports?.["5247/tcp"]?.[0]?.HostPort);
    const token = (env ?? []).find((entry) => entry.startsWith("JAIPH_SERVE_TOKEN="))?.slice("JAIPH_SERVE_TOKEN=".length);
    return port && token ? { port, token } : null;
  } catch {
    return null;
  }
}

// Between failed starts of one worker: 1, 2, 5, 10 and 15 min, then 15.
export const START_BACKOFF = [60000, 120000, 300000, 600000, 900000];

// Another failed start of `worker`: its next try waits longer.
export function noteFailure(worker) {
  if (worker.remote) return;
  worker.failures += 1;
  worker.backoffMs = START_BACKOFF[Math.min(worker.failures, START_BACKOFF.length) - 1];
}

// An agent container that did not start is removed (`docker rm -f`, its own
// timeout); only a fresh one of this start, never one holding a run. After a
// give-up Docker is also asked whether it answers at all. `error.dockerHung`
// says it does not. Returns `error`.
export async function abandonStart(worker, error, gaveUp) {
  if (worker.role !== "agent" || worker.remote || worker.adopted || !worker.container) return error;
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

// Starts the agent worker once its image is on this machine. Docker not
// answering, or no image, is a failed start: it backs off and says why.
export async function startAgent(workers) {
  const { agent, gate } = workers;
  // A remote worker checks the image on its host.
  if (workers.remote) return agent.start();
  const image = workers.config.workerImage;
  const found = await gate.call(["image", "inspect", "--format", "{{.Id}}", image]);
  if (found.timedOut) gate.markSuspect("docker image inspect");
  if (found.ok && !gate.suspect) return agent.start();
  agent.triedAt = Date.now();
  noteFailure(agent);
  agent.error = gate.suspect
    ? NOT_RESPONDING_NOTICE
    : `The worker image ${image} is not on this machine: build or pull it, or clear the worker image in Settings (factory.json "worker_image") or FACTORY_WORKER_IMAGE.`;
  throw new Error(agent.error);
}
