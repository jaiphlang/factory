// The agent containers' lifecycle in Docker: the labels that say which
// factory started one, stopping a replaced one once it has no live run,
// and, at start, stopping those an earlier process of this factory left
// behind.
//
// `docker` runs one docker command: (args) => Promise<{ ok, stdout, stderr }>.
// Tests pass a stand-in.

import { execFile } from "node:child_process";

import { stopLine } from "../core/kill-trace.mjs";

export const PREFIX = "jaiph-factory-";
export const STATE_LABEL = "jaiph-factory.state";
export const PROCESS_LABEL = "jaiph-factory.process";
// This process: its id and start time, so a later process that gets the
// same id is still a different owner.
export const PROCESS = `${process.pid}@${Date.now()}`;

export function runDocker(args) {
  return new Promise((done) => {
    execFile("docker", args, { timeout: 30000 }, (error, stdout, stderr) => done({ ok: !error, stdout, stderr: stderr || error?.message || "" }));
  });
}

// The `docker run` arguments that label a container as this process's.
export function labelArgs(config, owner = PROCESS) {
  return ["--label", `${STATE_LABEL}=${config.stateDir}`, "--label", `${PROCESS_LABEL}=${owner}`];
}

// Stops `name`. True when it is stopped or already gone.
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

// Stops each jaiph-factory-* container labelled with this factory's state
// directory and started by another process. Unlabelled containers, and
// those of another state directory (a child factory), are left alone.
export async function stopOrphans(docker, config, log, owner = PROCESS) {
  const format = `{{.Names}}\t{{.Label "${STATE_LABEL}"}}\t{{.Label "${PROCESS_LABEL}"}}`;
  const listed = await docker(["ps", "--filter", `name=${PREFIX}`, "--format", format]);
  if (!listed.ok) {
    log(`could not list agent containers left by an earlier run: ${listed.stderr.trim().split("\n")[0]}`);
    return [];
  }
  const stopped = [];
  for (const line of listed.stdout.split("\n")) {
    const [name, state, process] = line.split("\t");
    if (!name?.startsWith(PREFIX) || state !== config.stateDir || !process || process === owner) continue;
    if (await stopContainer(docker, name, `left by an earlier factory process (${process})`, log)) stopped.push(name);
  }
  return stopped;
}
