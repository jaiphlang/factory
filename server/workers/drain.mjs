// How agent containers leave a factory process: an idle one is stopped through
// Docker, one with a live run is never stopped (DockerConnector.stop), and at
// start the ones an earlier process left up are stopped or adopted. Each
// function takes the Workers it acts on. Also the local `jaiph serve`
// processes a factory that was killed outright left behind.

import { execFileSync } from "node:child_process";

import { listLeft, readContainer, removeStale, stopContainer } from "./containers.mjs";
import { alive, descendants, signal } from "./procs.mjs";

// Stops an idle retired container through Docker (`docker stop`, never -f),
// then ends its `docker run` client, which has nothing left to signal. A stop
// that fails leaves it retired and untouched.
export async function stopRetired(workers, worker, reason) {
  if (worker.container && !(await stopContainer(workers.runDocker, worker.container, reason, workers.log))) return;
  await worker.stop({ escalate: false });
  workers.retired.splice(workers.retired.indexOf(worker), 1);
}

// Whether `worker` serves a run that is still in flight.
export function holdsLiveRun(workers, worker) {
  return (worker.runs?.size ?? 0) > 0 || workers.activeRuns().some((entry) => entry.role !== "host" && workers.byRun(entry) === worker);
}

// Each container an earlier process of this factory left up: with no agent
// run in flight it is stopped; otherwise its port and token are read from
// Docker, it is kept as a retired container, and it is asked about each
// in-flight agent run. A run it does not know is not its own. A container
// Docker cannot describe is left as it is, never stopped. Created and
// Exited containers of this factory, left by a start that failed, are removed.
export async function adoptOrphans(workers) {
  const { log, runDocker } = workers;
  const active = workers.activeRuns().filter((entry) => entry.role !== "host");
  const { orphans, stale } = await listLeft(runDocker, workers.config, log);
  await removeStale(runDocker, stale, log);
  for (const { name, process } of orphans) {
    const reason = `left by an earlier factory process (${process})`;
    if (!active.length) {
      await stopContainer(runDocker, name, reason, log);
      continue;
    }
    const found = await readContainer(runDocker, name);
    if (!found) {
      log(`agent container ${name} (${reason}) may hold live runs and Docker cannot describe it; left as it is`);
      continue;
    }
    const worker = workers.newAgent();
    Object.assign(worker, { adopted: true, container: name, port: found.port, token: found.token, url: `http://127.0.0.1:${found.port}`, seeded: found.seeded });
    worker.runs = new Set();
    for (const entry of active) {
      // A run it cannot be asked about is kept: never stop a container on a guess.
      const run = await worker.getRun(entry.run_id).catch(() => ({}));
      if (run) worker.runs.add(entry.run_id);
    }
    workers.retired.push(worker);
    if (worker.runs.size) log(`adopted agent container ${name} (${reason}): it holds ${worker.runs.size} live run(s) and keeps them`);
    else await stopRetired(workers, worker, reason);
  }
}

// A factory killed outright (SIGKILL, out of memory) leaves its local
// `jaiph serve` processes running, with the runs they had, which the next
// start sends back in line and runs again. At start, before any worker of
// this process is up, every `jaiph serve` on this factory's state directory
// is such a leftover (the launcher lock keeps a second factory off it): each
// is stopped with what it started, SIGTERM then SIGKILL after `waitMs`.
// Returns their pids.
export async function stopLeftoverServes(workers, { waitMs = 5000, list = listProcesses } = {}) {
  const { stateDir } = workers.config;
  const left = list().filter(({ pid, ppid, command }) => pid !== process.pid && ppid !== process.pid
    && /\bjaiph\b.*\bserve\b/.test(command) && command.includes(`${stateDir}/`));
  if (!left.length) return [];
  const family = left.flatMap(({ pid }) => [pid, ...descendants(pid)]);
  workers.log(`stopping ${left.length} worker process(es) a factory that did not stop cleanly left running (pid ${left.map(({ pid }) => pid).join(", ")}), and ${family.length - left.length} they started`);
  for (const pid of family) signal(pid, "SIGTERM", workers.log, "workers.leftover");
  for (let waited = 0; waited < waitMs && family.some(alive); waited += 100) await new Promise((done) => setTimeout(done, 100));
  for (const pid of family.filter(alive)) signal(pid, "SIGKILL", workers.log, "workers.leftover");
  return left.map(({ pid }) => pid);
}

function listProcesses() {
  try {
    return execFileSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8", timeout: 10000, maxBuffer: 16 * 1024 * 1024 }).split("\n").map((line) => {
      const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
      return match ? { pid: Number(match[1]), ppid: Number(match[2]), command: match[3] } : null;
    }).filter(Boolean);
  } catch {
    return [];
  }
}
