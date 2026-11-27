# Isolation

**Summary.** Agents run either in a Docker container that sees the repository read-only, or on the host with no sandbox. This page is the owner of what each mode does and does not protect.

| Mode | Where agents run | What they can write |
|---|---|---|
| `--isolation docker` (default when Docker is running) | In a container, as your uid, read-only root filesystem, no capabilities, `no-new-privileges`. | Only a scratch directory, the run journal, and `/tmp`. The repository is mounted **read-only**. |
| `--isolation host` (default without Docker) | As you, on this machine. | Anything you can. The patch rules below still apply, but there is no sandbox. |

Isolation is `docker` or `host`. With `worker_host` set, agents run on another machine in the same mode; see [the remote agent worker](#a-remote-agent-worker-over-ssh-experimental), which is experimental.

Related repositories (`context` in [configuration](configuration.md)) are mounted read-only at `/context/<name>` in Docker mode; `/context` is mounted even when none is listed, so one added on the Resources page is seen without a restart. The data of child factories is a copy in the read-only handoff directory, `/handoff/children` ([the factories below](factories.md#reading-the-factories-below)); agents never get a child's address or token. In host mode a path or url checkout is a directory under this factory's state, and nothing stops a write there, but a patch still only carries changes to this repository. A sibling snapshot is sealed, so a write in it fails.

### Sibling clones

A context entry that names a sibling child (`child`) mounts that sibling's **landed snapshot**, not its live clone. The sibling publishes `state/landed` only after a landing, sync, save or undo has finished, as a tree of that commit. The published path is the real path (symlinks resolved), so `/var` and `/private/var` are one directory. The new tree is built aside. The previous files are set aside and put back if that new tree does not land. The `.git` file stays `gitdir: /dev/null` the whole time, including while a reader has the directory open, so git cannot walk up into the checkout (the state directory lives inside it) and create a lock. The files stay unwritable. A link that points outside the tree is dropped before the snapshot is sealed.

Docker bind-mounts that directory and nothing above it: `-v <snapshot>:/context/<name>:ro`. A write fails even for root. The live clone, the ledger and the token sit next to the snapshot on the host and are not mounted. A sibling on another host is not mounted; the Resources page shows a note and the build still runs. A sibling that is slow to answer is tried again; one that never answers is left unmounted.

Host mode does not hand the agent that path. The path's parent is the sibling's state directory, so `../clone`, `../ledger` and `../token` would be the live clone, the ledger and the UI token. The agent reads a sealed copy at `state/context/<name>`, the same place as other related repositories, refreshed when those refresh. The copy is not inside the sibling's state directory, and a write in it fails. A clean stop, including a start that refuses once the workers are up, makes `state/landed` and those copies writable again so the state directory can be removed. Stop waits until each worker process and the children it spawned are gone. A hard kill leaves them unwritable until the next start replaces them; `chmod -R u+w` on `state/landed` and `state/context/<name>` removes them then.

The [run archive](ledger.md#the-run-archive) is mounted read-only at `/archive` in Docker mode, so audits can read old runs; the control plane is its only writer, and makes the directory at start, before any worker, so Docker never creates it as root. In host mode it is a directory under the state directory and nothing stops an agent writing to it, as with related repositories.

The [ledger](ledger.md) is not mounted. The [improvement audit](schedules.md#the-improvement-audit) reads `history.csv`, `runs.csv` and the issue files, and only those three are mounted read-only, at `/ledger/history.csv`, `/ledger/runs.csv` and `/ledger/issues`, when each exists and is not a symlink. `state.json` holds child-factory admin tokens and is not mounted ([configuration](configuration.md)); neither are `patches/`, `dispatch.csv`, attachments or the inbox. A missing file is skipped. In host mode the script reads the ledger beside the clone, and an agent can read `state.json` there. The control plane remains the only writer.

While the clone's workflows do not load, the container serves the last good ones, mounted read-only at `/last-good` ([the pipeline](pipeline.md#when-the-workflows-do-not-load)).

A schedule runs on the agent worker unless it names the host ([the two workers](schedules.md#the-two-workers)). A schedule on the host worker gets `GITHUB_TOKEN` and `FACTORY_API` (the factory's API address and the workflows' token, which opens only the issue calls) and no agent credential; the agent container gets neither.

**Agent containers are stopped when no longer needed.** Each container is labelled with the factory's state directory and the process that started it. After a workflow change a fresh container takes new runs. The old one keeps only the runs it is serving (the oldest replaced container that has that run); a later change does not pin an idle container to a build that lives on an older one. On each tick a replaced container drops run ids that have left the in-flight set (finished, cancelled, interrupted, or cleared) and ids of runs another container is serving. With none left it is stopped with `docker stop`, never while a run uses it, and that is one log line. A stop that fails is logged and tried again on the next tick. If the current container plus the replaced ones exceed the agent slots in effect plus one (`max_agents`, or `FACTORY_MAX_CONCURRENT` when that override is set), idle replaced containers are stopped the same way; a replaced container that still serves a live run stays, and if the count is still over the cap that is one log line and the extras stay. At start, the factory stops every running `jaiph-factory-*` container that carries its own state directory and another process's label: one an earlier factory process left up. A container with no label, or with another state directory (a child factory has its own), is left alone. Stop those once by hand (`docker ps --filter name=jaiph-factory-`, then `docker stop <name>`). Each stop is logged with the container's name and why.

In Docker mode the scripts that commit (`land`, `sync`, `undo`, `save_files`) run on the host in a second worker that has no Claude credential. The container has no way to commit, and the commit scripts have no key.

## Agent credentials

`ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `CURSOR_API_KEY` and `OPENAI_API_KEY` are the agent credentials. Under Docker isolation they are removed from the environment of the host worker that runs scripts, and only the agent worker receives them. Under host isolation one worker runs both scripts and agents, so it holds all four. [Command schedules](schedules.md#where-a-command-runs) get none of them in either mode.

What Docker mode does not do:

- **The container has outbound network access.** Agents need the model API, and check commands usually need a package registry. Put an egress proxy in front if you need an allowlist.
- **The Claude credential is visible to the agents.** That is inherent.
- **A prompt-injected agent can still write a bad patch.** The guardrails, the reviewing agent, and your review are the defence; none is a proof.

The container shares the host kernel. [Decision: Firecracker](firecracker.md) weighs a microVM boundary instead.

## The worker image

The image agents run in is, in order: the effective Worker image saved in Settings (`worker_image` in [factory.json](configuration.md), or this machine's overlay), else `FACTORY_WORKER_IMAGE`, else `jaiph-factory/worker:latest`. It is chosen when the factory starts. A change saved in Settings does not touch the running factory or its runs: Settings shows the image in use until a restart, with a Restart button (see [restarting](running.md#restarting)). To change it: [Operating the factory](operations.md#change-the-worker-image).

When the default image `jaiph-factory/worker:latest` is missing, or [docker/Dockerfile](../docker/Dockerfile) changed, the launcher first tries the image this version's release published, pinned by digest, and uses it only when its attestation verifies and it was built from the same Dockerfile; otherwise it builds the image here ([releases](releases.md#the-worker-image-of-a-release)). It is the Jaiph runtime image plus Node. The bases are pinned in the Dockerfile to a version tag and the digest of their multi-arch index (`jaiph-runtime:0.16.2@sha256:…`, `node:22.23.5-bookworm-slim@sha256:…`), so a floating upstream tag cannot change the image. To bump, change tag and digest together; the Jaiph version in the runtime must match the one on the host. Set `JAIPH_RUNTIME` to build from another runtime image.

To add the toolchain your check command needs, build your own image and name it in Settings or `FACTORY_WORKER_IMAGE`. Such an image is never built or pulled for you: when it is not on the machine, the factory does not start, says which image is missing, and does not fall back to the default. Restart refuses to go ahead while it is missing.

## Sizing Docker

The CPUs and memory of the Docker VM (Docker Desktop, Colima and the like) bound everything the factory runs in Docker mode: every agent, and every check those agents run, share them. Give it at least 8 CPUs and 24 GB for 4 agents (`max_agents` in [configuration](configuration.md)).

## A remote agent worker over ssh (experimental)

With `worker_host` in [factory.json](configuration.md), the agent worker runs on that host: `docker run` there under Docker isolation, `jaiph serve` there under host isolation. The host worker, which commits, stays on this machine. Without `worker_host`, a worker starts exactly as above and nothing needs ssh. The launcher does not build or check the image here when the worker is remote.

- **ssh is locked down.** Every ssh runs with `-F /dev/null` (your `~/.ssh/config` is not read), `BatchMode=yes`, `ControlMaster=no`, `ControlPath=none`, `ForwardAgent=no`, `ForwardX11=no`, `PermitLocalCommand=no`, `StrictHostKeyChecking=yes` and `UserKnownHostsFile=<state>/worker-ssh/known_hosts`. Commands also get `ClearAllForwardings=yes`. The tunnel cannot, since OpenSSH would drop its forward too, so it gets only its one `-L 127.0.0.1:<port>:127.0.0.1:<port>`. Arguments are passed as a list, never through a shell here. Each word of the remote command is quoted for the host's shell, which must be a POSIX shell. `worker_ssh` is checked against a short list; see [configuration](configuration.md).
- **The host key is pinned.** Nothing is trusted by itself. While the host's key is not in `<state>/worker-ssh/known_hosts`, the factory reads it with `ssh-keyscan` and Settings shows its fingerprint. Compare it with the host's own (`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` there), then Accept. That writes the one key to the file. A key that changes later is refused and offered the same way.
- **Before it starts**, the factory checks the worker image on the host (`docker image inspect`; it is never pulled) or that `jaiph` is on the PATH of a non-interactive ssh login there. The worker then gets the same arguments a local one gets, with the mounts that hold the clone, the handoff files, scratch clones and runs pointed at the host's directories (below). The factory's own files (the contract, the entrypoint), the context, the archive and the ledger view are still mounted from this machine's paths, so the host must have them there, for example a container with sshd and this machine's Docker socket.
- **Credentials go over stdin.** The agent credentials and the worker's API token are written to ssh's stdin and become the worker's environment. They never appear on an ssh or docker command line, in the log or in the status. The tracker token stays here, and in host isolation its grant is empty. The ssh client gets only `PATH`, `HOME`, `USER`, `LOGNAME`, `SSH_AUTH_SOCK` and the locale from this machine's environment. When ssh's stdin closes, because the factory stopped the worker or the connection dropped, the worker on the host is stopped.
- **The API is reached through a tunnel.** It counts as open once its local port accepts a connection, within 15 seconds. A tunnel that drops while the worker runs is opened again after 5 s, then 10, 20, 40 and at most every 60 s.

## Where runs, worktrees and the mirror live

| | Local (no `worker_host`) | Remote (`worker_host`) |
|---|---|---|
| The clone agents read | `<state>/clone`, mounted read-only (Docker) or read through the process | A read-only mirror on the host, one directory per commit under `~/.jaiph-factory/<id>/mirror/`. Agents never write the factory's clone. |
| Scratch clones (worktrees) | `<state>/scratch` | `~/.jaiph-factory/<id>/scratch` on the host |
| Run journals and artifacts | `<state>/runs`, read from disk | `~/.jaiph-factory/<id>/runs` on the host, read through the worker's API over the tunnel |
| Handoff files (patches an agent is given) | `<state>/handoff`, mounted read-only | A copy on the host, sent before each run starts |

The `<id>` is a short hash of this factory's state directory, so two factories can share a host.

- **The mirror** is a copy of the clone, including `.git`, sent as a tar over ssh. Each commit of the clone gets its own directory, `mirror/<commit>`, made read-only for the host user and never changed once complete, so a run that started on it keeps its tree when the clone moves on. It is copied when the worker starts and after each landing and each sync (the clone moved); then a new agent worker is started on the newest mirror, and new runs go to it. The worker a run started on keeps serving it until it settles. A mirror is removed only when no worker serving a run has it mounted.
- **Runs.** The factory copies a run's journal into `<state>/remote-runs` on every tick while the run is in flight, so the runs page, the watchdog and Dr. Watson see it as they see a local run, with the output of a prompt still in progress counted as output. When the run finishes, its journal and its artifacts, the patch among them, are copied before it settles. The patch then goes through the usual patch gates, Review and Integrate; nothing about landing changes. The copies are dropped after 14 days; the host keeps the originals.
- **Recovery.** A tunnel that drops is opened again, and the run is read again by its run id; what was copied stays, and while the host does not answer the watchdog does not call the run stalled. A run that stays unreachable for 10 minutes is marked failed: "The agent worker on build@box has not answered for 10 minutes, so this run was marked failed. It was not started again on this machine." A factory restart does not re-attach a run that is still in flight: the worker on the host stops when the factory goes away, so that run is lost and is marked failed. A run that finished on the host before the restart is found there when the worker starts again, and is settled. Nothing is ever run again on this machine in its place; Retry runs the stage again on the host.

**When the host cannot be used, only the agent worker is down.** That happens when ssh is missing, the settings are refused, the key is not accepted or has changed, the login is refused, the host does not answer, or the image or jaiph is missing there. The status, a banner and one Activity line say why and what fixes it. Agent work waits, and nothing runs on this machine in its place. The rest of the factory works as usual: the UI, Settings, issues and syncing. Integrate runs on the agent worker, so approved patches wait for it. The factory tries again after 5 s, then 10, 20, 40 and at most every 60 s. Each attempt reads `worker_host` and `worker_ssh` again, so fixing the file or accepting the key is enough; Retry now on the banner tries at once. The reason on the banner is replaced in place. Activity gets one line when the worker goes down and one when it is connected again, never one per attempt.

`npm run test:remote-worker` starts the default image on a real host through the OpenSSH client. It runs only with `FACTORY_TEST_SSH_HOST=user@host` set, and optionally `FACTORY_TEST_SSH_ARGS` as a JSON list of `worker_ssh` arguments; otherwise it is skipped. The host needs Docker, `jaiph-factory/worker:latest`, and this machine's factory files, as above. After the worker is up, the test builds one issue with the stand-in agent: the run's status and journal are read through the tunnel and its patch lands through the gates.
