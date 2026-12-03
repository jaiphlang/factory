// A connector is where the agent worker runs: a local process, a local Docker
// container, or a host over ssh. The factory reaches the worker through one
// interface, so another place (a sandbox service, docs/sandboxing.md) is one
// more connector, not another set of checks in Workers.
//
//   start()        starts the worker; resolves { url, token, label }.
//   stop({drain})  ends it. With `drain`, a container that holds live runs
//                  keeps running for the next factory process to adopt.
//   health()       { up: true }, or { up: false, reason, retryAt }: one
//                  sentence on why it is down and when (ms since the epoch)
//                  the next start is tried.
//   info()         what Settings shows about it, or null when it shows nothing.
//   facts          { keepsRuns, deletesRuns, needsHostKey,
//                    survivesFactoryRestart, sharesRunsDirectory }:
//                  keepsRuns: runs sit in a store private to the worker (a
//                  container's tmpfs); deletesRuns: the factory deletes a
//                  settled run from the worker; needsHostKey: the place's
//                  key must be accepted first; survivesFactoryRestart: it
//                  keeps running when the factory stops; sharesRunsDirectory:
//                  it writes the factory's own runs directory.
//
// The three connectors wrap the existing workers and add nothing to them:
// ProcessConnector (host isolation), DockerConnector (Worker running
// docker), SshConnector (RemoteWorker, RemoteHome and the tunnel). Only the
// agent worker has one; the host worker has none. Bind mounts and the ssh
// mirror stay inputs of the wrapped worker. A connector is attached to the
// worker as `worker.connector` by attachConnector, called where the workers
// are made (index.mjs), so worker.mjs does not know about connectors.
//
// Still checked in Workers (index.mjs) by `remote`, `docker` or `split`,
// the next issue's work to replace with the interface:
//   - constructor: `docker`, `remote` and `split`; HostKeys only when
//     `remote`; the host worker's role ("host" when `split`, else "all"); the
//     agent worker is the host worker unless `split`; runDocker is the
//     host's docker when `remote`, else the gate.
//   - newAgent: RemoteWorker when `remote`, else Worker.
//   - invoke: moveMirror before an agent run when `remote`.
//   - retire: pruneMirrors when `remote`.
//   - capRetired, current, serving: `split` decides which workers count.
//   - start: adoptOrphans when `docker` and not `remote`; the agent starts
//     separately when `split`.
//   - revive: `split` picks startAgent; `instanceof RemoteWorker` picks
//     which failures are logged.
//   - dockerBack, problemList: `docker` and `remote` choose the notice.
//   - retryNow, refreshMirror, moveMirror, pruneMirrors, trustHost: `remote`
//     only; the ssh mirror and the host key are not behind the interface.
//   - remoteInfo: `remote` chooses whether Settings shows anything.
//   - stop, restarting, restarts, lines: `split` includes the agent worker.
// and in the modules Workers calls:
//   - commands.mjs: dockerCommand mounts, and the `remote` and `docker`
//     checks of the runs directory in the fallback of keepsRuns / runsViaApi.
//   - containers.mjs startAgent, noteFailure and abandonStart: `remote`.
//   - drain.mjs letGo: `remote`.
//   - worker.mjs start: `remote` for the "not responding" notice.
// Outside the package, `worker.remote` is read by settle.mjs, the factory's
// tick (index.mjs), workflows.mjs and the start banner in main.mjs.

import { RemoteWorker } from "./remote.mjs";

export { RemoteWorker };

const RETRY_MS = 60000;

class Connector {
  constructor(worker, facts) {
    this.worker = worker;
    this.facts = Object.freeze({ needsHostKey: false, survivesFactoryRestart: false, ...facts });
  }

  async start() {
    await this.worker.start();
    const { url, token, label } = this.worker;
    return { url, token, label };
  }

  stop({ drain = false } = {}) {
    const { worker } = this;
    return worker.stop(drain && worker.container ? { release: true } : {});
  }

  health() {
    const { worker } = this;
    if (worker.running) return { up: true };
    const reason = worker.error || `The ${worker.label} is not running.`;
    return { up: false, reason, retryAt: (worker.triedAt || Date.now()) + (worker.retryMs ?? (worker.backoffMs || RETRY_MS)) };
  }

  info() {
    return null;
  }
}

// Host isolation: the agent worker is the one local process that runs every def.
export class ProcessConnector extends Connector {
  constructor(worker) {
    super(worker, { keepsRuns: false, deletesRuns: false, sharesRunsDirectory: true });
  }
}

// Docker isolation: the agent worker is a local container. Its runs stay in
// the container (and are deleted once copied) unless FACTORY_WORKER_RUNS=mount.
export class DockerConnector extends Connector {
  constructor(worker) {
    const own = worker.config?.workerRuns === "api";
    super(worker, { keepsRuns: own, deletesRuns: own, sharesRunsDirectory: !own, survivesFactoryRestart: true });
  }
}

// A host over ssh: a container or a process there, reached through a tunnel.
// Its runs are read through the API; the factory does not delete them.
export class SshConnector extends Connector {
  constructor(worker) {
    super(worker, { keepsRuns: false, deletesRuns: false, sharesRunsDirectory: false, needsHostKey: true });
  }

  info() {
    return this.worker.info();
  }
}

// Puts the connector that matches `worker` on it and returns the worker.
export function attachConnector(worker) {
  const Kind = worker instanceof RemoteWorker ? SshConnector : worker.config?.isolation === "docker" ? DockerConnector : ProcessConnector;
  worker.connector = new Kind(worker);
  return worker;
}
