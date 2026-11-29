// How agent containers leave a factory process: an idle one is stopped through
// Docker, one with a live run is never stopped, and at start the ones an
// earlier process left up are stopped or adopted. Each function takes the
// Workers it acts on.

import { listLeft, readContainer, removeStale, stopContainer } from "./containers.mjs";

// Stops an idle retired container through Docker (`docker stop`, never -f),
// then ends its `docker run` client, which has nothing left to signal. A stop
// that fails leaves it retired and untouched.
export async function stopRetired(workers, worker, reason) {
  if (worker.container && !(await stopContainer(workers.runDocker, worker.container, reason, workers.log))) return;
  await worker.stop({ escalate: false });
  workers.retired.splice(workers.retired.indexOf(worker), 1);
}

// Whether `worker` serves a run that is still in flight.
function holdsLiveRun(workers, worker) {
  return (worker.runs?.size ?? 0) > 0 || workers.activeRuns().some((entry) => entry.role !== "host" && workers.byRun(entry) === worker);
}

// When the factory stops: a container with a live run is let go of by ending
// only its `docker run` client, so it keeps running and the next process
// adopts it. An idle one is stopped through Docker first.
export async function letGo(workers, worker) {
  if (workers.remote || !worker.container) return worker.stop();
  if (holdsLiveRun(workers, worker)) return worker.stop({ release: true });
  if (await stopContainer(workers.runDocker, worker.container, "the factory stops", workers.log)) return worker.stop({ escalate: false });
  // Docker did not stop it, so it may still hold work: only the client goes.
  return worker.stop({ release: true });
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
    Object.assign(worker, { adopted: true, container: name, port: found.port, token: found.token, url: `http://127.0.0.1:${found.port}` });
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
