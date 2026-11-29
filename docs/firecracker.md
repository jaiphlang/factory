# Decision: Firecracker for the agent worker

**Summary.** This page records whether to move the agent worker from a Docker container to a Firecracker microVM. Recommendation: stay on Docker for now. Run the KVM check below on the machines that host the factory. If KVM is missing, keep Docker and harden it (gVisor is the cheapest step up). If KVM is present, migrate in the five phases at the end. Status: proposed, experimental. Nothing in the factory changes until a maintainer files the follow-up issues.

## Threat model

Untrusted text reaches agents: issue bodies, tracker items, notes, and code and tool output in the repository. A prompt-injected agent runs whatever the agent CLI lets it run, so it can run arbitrary code as the worker user. What we must contain is that code. It must not escape to the host, read the host's secrets (tracker tokens, other factories' tokens, or the ledger's `state.json`), or write to the clone. A bad patch is a separate problem. The patch gates handle it ([isolation](isolation.md), [pipeline](pipeline.md)), and a sandbox does not change it.

## What Docker gives today

[isolation.md](isolation.md) owns this behaviour. The facts that matter for this decision, from the code:

- **Long-lived workers, not one sandbox per run.** In Docker mode, `Workers` starts two `jaiph serve` processes ([server/workers/index.mjs](../server/workers/index.mjs) `Workers`). The *host* worker is a local process with no agent credentials. It runs the defs in `HOST_DEFS` (`sync`, `land`, `undo`, …). The *agent* worker is a container, and every new agent run goes to the current one, up to `JAIPH_SERVE_MAX_CONCURRENT` runs at a time. Usually there is one agent container, but after workflow changes there can be several (see below).
- **Start.** `dockerCommand()` ([server/workers/commands.mjs](../server/workers/commands.mjs)) builds a `docker run --rm --init --pull never` with a read-only root, `--cap-drop ALL`, `no-new-privileges`, `--pids-limit 1024`, an optional `--memory` (`FACTORY_WORKER_MEMORY`), the host uid, and a 2 GB `/tmp` tmpfs. It publishes port 5247 on `127.0.0.1` only. `start()` ([server/workers/worker.mjs](../server/workers/worker.mjs) `Worker.start`) waits for "listening on" on stderr, then polls `/healthz` for up to 30 s.
- **Mounts.** The clone is `/repo:ro`, the patch handoff is `/handoff:ro`, related repositories are `/context:ro`, the run archive is `/archive:ro`, and `/scratch` and `/runs` are read-write. The improvement audit may also see `history.csv`, `runs.csv` and `issues/` read-only under `/ledger`. `state.json` and the rest of the ledger are not mounted ([isolation](isolation.md)). The entrypoint, `contract.json` and `demo/` are mounted read-only from the installation, so the image holds only the toolchain.
- **Collecting output.** The control plane starts a def over HTTP with a bearer token (`invoke`, `getRun`, `cancel`). It reads the run journal and artifacts, including `changes.patch` ([flows/build.jh](../flows/build.jh), header comment), straight from the shared runs directory ([server/workspace/runs.mjs](../server/workspace/runs.mjs) `RunsReader`, created in [server/main.mjs](../server/main.mjs)). Agents clone from `/repo` into `/scratch` ([flows/lib/git.jh](../flows/lib/git.jh) `open_scratch`). Both depend on host directories that are live and shared.
- **Stop and restart.** `stop()` ([server/workers/worker.mjs](../server/workers/worker.mjs) `Worker.stop`) sends SIGTERM, then a second SIGTERM at 3 s, then `docker rm -f` and SIGKILL at 8 s. A retire or a factory stop uses it differently: an idle container is stopped with `docker stop` and its client then ends with no escalation, and a container with a live run loses only its `docker run` client ([isolation](isolation.md)). A worker that exits is restarted with backoff. After a workflow change, `refreshAgent()` ([server/workers/index.mjs](../server/workers/index.mjs) `Workers.refreshAgent`, called from [server/factory/workflows.mjs](../server/factory/workflows.mjs) `applyFlowChanges`) restarts the agent container only when no agent runs are active (`restart()`, [server/workers/worker.mjs](../server/workers/worker.mjs) `Worker.restart`). Otherwise it starts a fresh container for new runs and keeps the old one until it has no live run; `retire()` ([server/workers/index.mjs](../server/workers/index.mjs) `Workers.retire`) then stops it, and idle replaced containers over the slot cap too ([isolation](isolation.md)). Each workflow change during long runs can add one more container while a live run still needs the old one.
- **Secrets.** Only `JAIPH_SERVE_TOKEN`, the agent keys in `AGENT_SECRETS` ([server/workers/commands.mjs](../server/workers/commands.mjs)) and `JAIPH_AGENT_MODEL` are passed into the container with `-e`. The entrypoint grants tracker tokens as empty ([docker/worker-entrypoint.sh](../docker/worker-entrypoint.sh), the `grants` list).
- **Network.** The container has full outbound access through Docker's bridge, as [isolation.md](isolation.md) says.
- **Image.** The launcher builds `jaiph-factory/worker:latest` when it is missing or when the Dockerfile's hash changes (`buildDefaultImage`, [bin/factory](../bin/factory)). The image is the Jaiph runtime image plus Node ([docker/Dockerfile](../docker/Dockerfile)). Both bases are pinned to a version tag plus an `@sha256:` digest (`jaiph-runtime:0.16.2@sha256:…`, `node:22.23.5-bookworm-slim@sha256:…`), so a moved upstream tag cannot change the default image ([isolation](isolation.md)). A custom `worker_image` or `JAIPH_RUNTIME` override is pinned only if its owner pins it.
- **Selection.** The launcher picks Docker isolation when `docker version` succeeds and falls back to host mode otherwise ([bin/factory](../bin/factory), the `FACTORY_ISOLATION` default).

The boundary is the Linux kernel. Namespaces, a dropped capability set, Docker's default seccomp profile and a non-root uid all sit on the host kernel. If a kernel bug is reachable from that surface, the agent's code can reach the host.

## What Firecracker adds

Firecracker runs each worker as a KVM guest with its own kernel. Code in the guest talks to the host only through a few virtio devices (block, net, vsock) and the Firecracker VMM, which runs under the `jailer` (chroot, cgroups, seccomp, unprivileged uid). The attack surface becomes the hypervisor and the VMM instead of the host kernel's full syscall interface. That is the main gain. The other parts of the threat model do not change: agents still have network access and the Claude credential, and they can still write bad patches.

## What it costs

| Area | Today (Docker) | With Firecracker |
|---|---|---|
| Host | Any OS with a Docker daemon, including Docker Desktop on macOS | Linux with `/dev/kvm`: bare metal, or a cloud VM with nested virtualisation. macOS and Windows hosts are out and fall back to host mode. |
| Image | One Dockerfile, built by the launcher | An uncompressed guest kernel plus an ext4 rootfs, built from the same pinned bases, with their own build, digest and rebuild-on-change logic in place of `buildDefaultImage` |
| Shared directories | Bind mounts, live in both directions | Firecracker has no shared-folder device (no virtio-fs or 9p). The clone, handoff, context, scratch and runs directories need another path: block images, a file service over vsock, or NFS over the tap. **This is the largest code change.** The runs reader and `/repo` freshness both depend on live sharing. |
| Start and stop | `docker run` and signals; `docker rm -f` | Write a VM config, launch `jailer` and `firecracker`, wait for the guest to listen, then stop it with `SendCtrlAltDel` or by killing the VMM. Clean up taps, the chroot and the block images. |
| Control-plane traffic | `-p 127.0.0.1:<port>:5247` | A tap device and a host route to the guest, or a vsock-to-TCP proxy on the host |
| Outbound network | Docker bridge and NAT | Per-VM tap, NAT and an iptables rule. Setting these up needs `CAP_NET_ADMIN` on the host, which the launcher does not need today. This is also where an egress allowlist would fit. |
| Secrets | `-e KEY` from the launcher's environment | The kernel command line is readable in the guest and the logs, so it is not an option. Use the MMDS metadata service or a file on a per-boot block device, and wipe it on stop. This must keep the "agent keys only" rule. |
| Startup | Seconds, almost all of it `jaiph serve` starting | The guest boots in about a second. `jaiph serve` startup is the same. Startup is paid at factory start and after each workflow change, not per run, because workers are long-lived. A change during active runs boots a second VM while the old one drains. |
| Resources | Shared page cache, optional memory cap | A fixed memory and vCPU size per VM, set up front. `/tmp` as tmpfs counts against guest memory. Expect a small per-VM overhead and less sharing between concurrent runs. Size the host for the old and new agent VMs together, plus one more per workflow change made while long runs are in flight. |

Docker stays needed during the migration and for every host without KVM. Both runners will coexist for a long time.

## KVM is an open prerequisite

Nobody has confirmed KVM on the machines that run the factory. Check each one:

```bash
ls -l /dev/kvm                           # must exist
test -r /dev/kvm && test -w /dev/kvm && echo "kvm usable by $(id -un)"
grep -cwE 'vmx|svm' /proc/cpuinfo        # x86: above 0 means CPU virtualisation is exposed
lsmod | grep -w kvm                      # kvm plus kvm_intel or kvm_amd loaded
```

On a cloud VM, a missing `/dev/kvm` usually means the instance type has no nested virtualisation. Moving to a bare-metal or nested-capable type is a cost decision for the operator.

**If the check fails, stay on Docker and harden it.** The options, cheapest first:

- **gVisor** (`--runtime=runsc`): a user-space kernel that intercepts the container's syscalls. It needs no KVM, keeps the Dockerfile and the bind mounts, and is mostly a `docker run` flag. Check commands run somewhat slower and some syscalls are unsupported.
- **Docker hardening**: a seccomp profile tighter than the default, rootless Docker or user namespaces, and an egress proxy ([isolation.md](isolation.md) already suggests one).
- **Kata Containers**: a VM per container behind the Docker or containerd interface. It needs KVM too, so it is an alternative to Firecracker, not a fallback. It does give virtio-fs shared directories, which would remove the largest cost above.

## Recommendation

Do not start the Firecracker runner yet. File phase 1 first. If the check fails on the hosts that matter, close the migration and file one hardening issue (gVisor as an opt-in runtime). If the check passes, compare Kata with phases 3 and 4 in that spike. Kata keeps bind-mount semantics and may give the same boundary with much less new code. Go ahead with plain Firecracker only if Kata does not fit.

## Follow-up issue drafts

Risk uses the triage scale (1–10, [pipeline](pipeline.md)). Every step that touches the sandbox or secrets is rated 8 or higher, so none skips plan review.

1. **KVM host check and spike. Risk 3.** Run the check on every production host and record the result. On one KVM host, boot a Firecracker guest by hand with the worker's rootfs. Run `jaiph serve` in it, reach it from the host, and time startup. Try the same with Kata. Write the result into this page. Done when the go/no-go is recorded. No product code changes.
2. **Kernel and rootfs pipeline with pinned digests. Risk 8.** Build the guest kernel and an ext4 rootfs from the pinned worker image, record their sha256 digests, and rebuild when the inputs change, like `buildDefaultImage`. The rootfs is what agents run in, so it is a supply-chain boundary. Done when two builds from the same inputs produce the same digests and the guest reports the pinned `jaiph --version`.
3. **Worker runner abstraction. Risk 8.** Split `dockerCommand()` and the Docker parts of `start`, `stop` and `imageExists` behind a runner interface with a `docker` implementation. Choose it with a setting next to `--isolation`. Done when the Docker runner's arguments are identical to today's (a test asserts the `docker run` argument list) and existing tests pass.
4. **Firecracker runner with network and secret handling. Risk 9.** Implement the runner: jailer launch, tap and NAT, the control-plane route, the shared-directory path from phase 1, and secret injection through MMDS or a per-boot device. Keep every rule in [isolation.md](isolation.md): read-only clone, handoff and context; only the agent keys inside the guest; tracker tokens on the host. Done when the demo runs end to end in a guest and a test proves that no tracker or factory token reaches the guest.
5. **Rollout. Opt-in: risk 8. Default switch and Docker removal: risk 9.** Ship Firecracker as an opt-in isolation mode, documented in [isolation.md](isolation.md) and [configuration.md](configuration.md), and run it on one factory for a few weeks. Then make it the default where `/dev/kvm` is usable. Remove the Docker runner only if no supported host still needs it. Hosts without KVM need Docker, so removal may never happen.
