# Decision: sandboxing

**Summary.** Status: **proposed**, steps 1 to 4 built for local Docker, and the connector interface in place (record written 2026-12-02). The factory reaches its agent worker in one way, whatever runs it. A **connector**, one per place that can run a worker (local Docker, a host over ssh, later a sandbox service), starts and stops the worker and puts files in. Everything about runs goes through the worker's own HTTP API, `jaiph serve`, which stays a general tool with nothing added for the factory but the deletion of finished runs. Nothing is shared on disk. This record replaces the Firecracker decision: a microVM or a hosted sandbox becomes one more connector, not a second design. [Isolation](isolation.md) owns what runs today.

## The problem

The factory talks to its agent worker in two ways at once ([isolation](isolation.md)):

- **The API.** `jaiph serve` starts, checks and cancels runs, and serves a run's journal and artifacts.
- **Shared folders.** Until steps 2 to 4, Docker bind-mounted the clone, related repositories, the run archive, part of the ledger and scratch, and the factory read partial work straight from disk. A local container now has none of them: they are seeded or put in, and the only mount left is the runs directory under the `FACTORY_WORKER_RUNS=mount` fallback. The ssh worker still mounts them.

The shared folders are why each new place to run agents is hard. The ssh worker has to copy the clone as tar, rewrite the mount paths, and read runs through the API anyway. Handoff files are put in over ssh, not mounted, so the host does not need this machine's handoff directory. The mounts it does not move (`/context`, `/archive`, the ledger view, the factory's own files) must exist at the same paths on the host, so it works only where the host shares this machine's filesystem. A sandbox service has no shared disk at all.

## The decision

Three parts, each with one job:

| Part | Does | How many |
|---|---|---|
| **Connector** | Starts the worker with its secrets and returns its address; puts files in; stops it | One per place: local Docker, ssh, a sandbox service |
| **Worker API** (`jaiph serve`) | Starts, checks and cancels runs; serves their journals and artifacts; deletes a finished run | One, the same everywhere |
| **Factory** | Pipeline, gates, ledger. Prepares inputs, hands them to the connector, reads runs only through the API | One, unchanged |

Files go in through the connector, not through `jaiph serve`. Every place that can run a worker already has its own way to move files there (`docker exec`, ssh, a sandbox service's file API), and `jaiph serve` runs standalone in other settings, where an upload endpoint would only add a surface to secure.

The host worker is not part of this. It writes the factory's clone during sync, land and ship, holds no agent credentials, and stays a local process with direct access to the state directory.

## How each thing travels

| What | Today (local Docker) | With one channel |
|---|---|---|
| Run journals and artifacts | **API** (built). Copied into `<state>/runs` while the run is in flight and in full before it settles; the worker then deletes its own copy | Same; later on the `/events` stream instead of a poll |
| The clone | **Seeded** (built): put in as root at `/repo` right after the container starts, sealed, then the entrypoint runs; a fresh container per commit ([isolation](isolation.md#how-a-local-container-gets-the-clone-and-the-factorys-files)) | Same, through the connector's file API |
| Handoff files | Put in before the run, root-owned and sealed read-only, read at `/handoff` (built). While another run holds them, a put adds files and deletes nothing; otherwise it replaces. Owner write is restored, then the tree is sealed again | Same |
| Related repositories | **Seeded** (built) at `/context/<name>` with the clone; a refresh or a new one moves the next run to a fresh container | The factory still fetches them with your credentials, then the connector puts in a tree per changed commit. Each run is pinned to the versions it started with. A sibling factory's landed snapshot travels the same way, so siblings on other machines work too |
| Audit data (ledger view, archive, recent runs) | **Handed off** (built): the factory builds the digest and puts it at `/handoff/audit/digest.json`; nothing else is put in | The factory computes the digest the audit needs; the connector puts in only that |
| The factory's own files (entrypoint, contract, helpers) | **Seeded** (built) at `/inputs/factory` from the installation at each start, so a custom worker image needs none of them | Same |
| Partial work of a run cut off by its budget | **Through the connector** (built): `/scratch` is the container's own volume, and the connector diffs its scratch clones there before the run is cancelled | Written by the run as an artifact |
| Credentials | `-e` at `docker run`, or ssh stdin | Unchanged: the connector's job |

A content-addressed input is never changed once put in, and is named by what it holds (`repo@<commit>`, `context-web@<commit>`). The factory removes one when no worker serving a run still uses it, as the ssh mirror does today. Handoff is the shared tree those runs read at `/handoff`: a put while one of them holds it adds files and deletes nothing, and the tree is removed only when the last of them ends. The remove goes through the same per-worker queue as the puts, so a new run never starts while the old files are still being deleted, and a failing remove does not block the queue.

How each connector puts files in:

| Connector | Put files in |
|---|---|
| Local Docker | `docker exec -i -u 0 <container> tar -x -C /inputs/<name>`, into a tmpfs, then sealed read-only. A later put or remove runs `chmod -R u+w` first, because `--cap-drop ALL` leaves root unable to unlink a mode-555 directory. An overlay put, used while another run holds the tree, skips the delete |
| ssh | A tar over ssh (as the mirror does: `replace`, or `overlay` when another run holds the tree), or the same `docker exec` run on the host |
| Sandbox service | The service's file API |

## What it costs

- **Local Docker loses zero-copy reads.** It sends the repository when a worker starts and after each landing, and copies journals over HTTP. On one machine this is cheap; the ssh worker shows it works.
- **Inputs must stay read-only to agents.** A bind mount with `:ro` stops even root. Put in by `docker exec -u 0`, the files belong to root and are sealed (`chmod a-w`, directories stay traversable). Agents, which run as your uid, cannot create, change or delete them; every put checks that as the agent user and refuses to leave the files in place if a write succeeded. `--cap-drop ALL` also takes CAP_DAC_OVERRIDE from root, so a later replace or remove restores owner write (`chmod -R u+w`) before it deletes, and an overlay put does the same before it adds files. Either put seals again. A connector that cannot write as another user (some sandbox services) needs another guard: each run checks out the exact commit the factory named and verifies it with git (`transfer.fsckObjects`), which detects any change to the repository.
- **A container's runs live in a tmpfs** (4 GB) until each has settled; the factory then deletes it from the worker. A jaiph older than 0.16.4 has no delete, and its runs go when the container does.

## Order of work

Each step ships alone, and Docker keeps working throughout.

0. **The connector interface.** Built: `server/workers/connector.mjs` defines `start`, `stop`, `health`, `info`, `facts`, `put` and `remove`, with a process, a Docker and an ssh connector around the existing workers. `Workers`, the doctor, the workflows, `main.mjs` and the remote-runs reader call the connector or read its `facts` instead of checking `remote`, `docker` or `split`; the header lists the few checks that stay and why.

1. **Runs through the API for local Docker.** Built: the agent container keeps its runs at `/jaiph-runs` and the factory copies them into `<state>/runs` ([isolation](isolation.md#how-the-factory-reads-an-agents-runs)). `FACTORY_WORKER_RUNS=mount` falls back to the shared directory while this proves itself.
2. **Delete settled runs from the worker.** Built in the factory; needs jaiph 0.16.4 (`DELETE /runs/{id}`) in the worker image.
3. **Handoff, audit digest and partial work.** Handoff is built: the connector puts the files in before the run and removes them after, and the `/handoff` bind mount is gone. The audit digest is built (the factory computes it and hands it off), and partial work is read through the connector from the container's own `/scratch`. That removed `/ledger`, `/archive`, the `/runs` read-only mount and `/scratch`.
4. **The clone and related repositories as inputs.** The clone, the last good workflows and the factory's own files are seeded (built: `server/workers/seed.mjs`), which removes the `/repo`, `/last-good` and eight `/opt/factory` mounts. Related repositories and declared siblings' landed snapshots are seeded at `/context/<name>` the same way (built), which removes the `/context` mount.
5. **The ssh worker on the same path.** Its connector starts the container, opens the tunnel and puts files in; the mount rewriting and the rule that paths must match on the host go away.

After step 5, a microVM (Firecracker), gVisor, or a hosted sandbox is a new connector and nothing else.

## Not decided here

- **One worker per run.** Today many runs share one long-lived container. One sandbox per run would stop runs reading or disturbing each other. The design above does not depend on that choice, and makes it cheaper to try later.
- **Outbound network.** Agents keep full outbound access. An allowlist belongs in the connector, where the network is set up.
- **The worker token inside the container.** Agents run as the same user as `jaiph serve`, so they can likely read its token from `/proc`. Not yet confirmed; running agent steps as a separate user would close it.
