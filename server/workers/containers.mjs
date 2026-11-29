// The agent containers' lifecycle in Docker: the labels that say which
// factory started one, stopping a replaced one once it has no live run,
// and, at start, finding those an earlier process of this factory left
// behind (index.mjs adopts the ones that still hold a run).
//
// `docker` runs one docker command: (args) => Promise<{ ok, stdout, stderr }>,
// the gate in docker-gate.mjs. Tests pass a stand-in.

import { stopLine } from "../core/kill-trace.mjs";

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

// The running jaiph-factory-* containers labelled with this factory's state
// directory and started by another process: [{ name, process }]. Unlabelled
// containers, and those of another state directory (a child factory), are
// not listed.
export async function listOrphans(docker, config, log, owner = PROCESS) {
  const format = `{{.Names}}\t{{.Label "${STATE_LABEL}"}}\t{{.Label "${PROCESS_LABEL}"}}`;
  const listed = await docker(["ps", "--filter", `name=${PREFIX}`, "--format", format]);
  if (!listed.ok) {
    log(`could not list agent containers left by an earlier run: ${listed.stderr.trim().split("\n")[0]}`);
    return [];
  }
  const found = [];
  for (const line of listed.stdout.split("\n")) {
    const [name, state, process] = line.split("\t");
    if (!name?.startsWith(PREFIX) || state !== config.stateDir || !process || process === owner) continue;
    found.push({ name, process });
  }
  return found;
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
