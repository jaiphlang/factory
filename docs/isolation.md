# Isolation

**Summary.** Agents run either in a Docker container that sees the repository read-only, or on the host with no sandbox. This page is the owner of what each mode does and does not protect.

| Mode | Where agents run | What they can write |
|---|---|---|
| `--isolation docker` (default when Docker is running) | In a container, as your uid, read-only root filesystem, no capabilities, `no-new-privileges`. | Only a scratch directory, the run journal, and `/tmp`. The repository is mounted **read-only**. |
| `--isolation host` (default without Docker) | As you, on this machine. | Anything you can. The patch rules below still apply, but there is no sandbox. |

SSH workers are experimental and not offered. Isolation is `docker` or `host`.

Related repositories (`context` in [configuration](configuration.md)) are mounted read-only at `/context/<name>` in Docker mode; `/context` is mounted even when none is listed, so one added on the Resources page is seen without a restart. The data of child factories is a copy in the read-only handoff directory, `/handoff/children` ([the factories below](factories.md#reading-the-factories-below)); agents never get a child's address or token. In host mode agents read them from the factory's checkouts and nothing stops a write, but a patch still only carries changes to this repository.

The [run archive](ledger.md#the-run-archive) is mounted read-only at `/archive` in Docker mode, so audits can read old runs; the control plane is its only writer, and makes the directory at start, before any worker, so Docker never creates it as root. In host mode it is a directory under the state directory and nothing stops an agent writing to it, as with related repositories.

While the clone's workflows do not load, the container serves the last good ones, mounted read-only at `/last-good` ([the pipeline](pipeline.md#when-the-workflows-do-not-load)).

A [command schedule](schedules.md#where-a-command-runs) runs where the agents run: in the container in Docker mode, as you in host mode. It works in a scratch clone and gets no credential.

**Agent containers are stopped when no longer needed.** Each container is labelled with the factory's state directory and the process that started it. After a workflow change a fresh container takes new runs; the old one is stopped with `docker stop` once its last run settles, never while a run uses it. A stop that fails is logged and tried again on the next tick. At start, the factory stops every running `jaiph-factory-*` container that carries its own state directory and another process's label: one an earlier factory process left up. A container with no label, or with another state directory (a child factory has its own), is left alone. Each stop is logged with the container's name and why.

In Docker mode the scripts that commit (`land`, `sync`, `revert`, `save_files`) run on the host in a second worker that has no Claude credential. The container has no way to commit, and the commit scripts have no key.

What Docker mode does not do:

- **The container has outbound network access.** Agents need the model API, and check commands usually need a package registry. Put an egress proxy in front if you need an allowlist.
- **The Claude credential is visible to the agents.** That is inherent.
- **A prompt-injected agent can still write a bad patch.** The guardrails, the reviewing agent, and your review are the defence; none is a proof.

The container shares the host kernel. [Decision: Firecracker](firecracker.md) weighs a microVM boundary instead.

## The worker image

The image agents run in is, in order: the Worker image saved in Settings (`worker_image` in [factory.json](configuration.md)), else `FACTORY_WORKER_IMAGE`, else `jaiph-factory/worker:latest`. It is chosen when the factory starts. A change saved in Settings does not touch the running factory or its runs: Settings shows the image in use until a restart, with a Restart button (see [restarting](configuration.md)).

The launcher builds the default image `jaiph-factory/worker:latest` when it is missing, and again when [docker/Dockerfile](../docker/Dockerfile) changes. It is the Jaiph runtime image plus Node. The bases are pinned in the Dockerfile to a version tag and digest (`jaiph-runtime:0.16.0@sha256:…`, `node:22.23.5-bookworm-slim@sha256:…`), so a floating upstream tag cannot change the image. To bump, change tag and digest together; the Jaiph version in the runtime must match the one on the host. Set `JAIPH_RUNTIME` to build from another runtime image.

To add the toolchain your check command needs, build your own image and name it in Settings or `FACTORY_WORKER_IMAGE`. Such an image is never built or pulled for you: when it is not on the machine, the factory does not start, says which image is missing, and does not fall back to the default. Restart refuses to go ahead while it is missing.
