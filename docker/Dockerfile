# Jaiph Factory agent worker: the container agents run in when the factory is
# started with --isolation docker.
#
# It holds no code of the project and no workflows. A local container is
# seeded after it starts (server/workers/seed.mjs): the factory puts the clone
# in at /repo, its own files at /inputs/factory and the related repositories
# at /context, all read-only to agents, and the workflows are served from
# /repo. The files under /opt/factory are for a container started by hand and
# for one on an ssh host, which mounts the factory's copies over them. The
# image is the Jaiph runtime (jaiph plus the agent CLIs and git) and a Node
# toolchain for check commands. Derive your own image for other toolchains
# and point FACTORY_WORKER_IMAGE at it.
#
# The launcher builds this once:
#   docker build -f docker/Dockerfile -t jaiph-factory/worker:latest .
#
# Both bases are pinned to a version tag and a digest, so a moved or replaced
# tag upstream cannot change the image. The runtime tag must be the Jaiph
# version the host runs (jaiph --version). To bump, resolve the new digest
# from the registry (docker buildx imagetools inspect <name>:<tag>) and change
# tag and digest together; the launcher rebuilds when this file changes.

ARG JAIPH_RUNTIME=ghcr.io/jaiphlang/jaiph-runtime:0.16.4@sha256:0facf0e25b58aaf183ae7dbfa9e0232ab5aa3602bc26eca8ad4bad7b265fa01c
ARG NODE_IMAGE=node:24.24.0-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8

FROM ${NODE_IMAGE} AS node

FROM ${JAIPH_RUNTIME}
USER root
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
 && node --version && npm --version && jaiph --version
# The design reference (docs/design/design.png) is rendered by the base
# image's pinned headless Chrome; a base without it must fail the build.
RUN test -x /opt/chrome-headless-shell/chrome-headless-shell \
 || { echo "missing /opt/chrome-headless-shell/chrome-headless-shell in the base image" >&2; exit 1; }
COPY --chown=root:root contract.json /opt/factory/contract.json
COPY --chown=root:root demo /opt/factory/demo
COPY --chown=root:root docker/worker-entrypoint.sh /opt/factory/worker-entrypoint.sh
RUN chmod 0755 /opt/factory/worker-entrypoint.sh /opt/factory/demo/fake-agent /opt/factory/demo/fake-usage
# The launcher runs the container as your uid, which has no /etc/passwd entry
# here, and the root filesystem is read-only. Tools that look up their own user
# (initdb, ssh, some test runners) fail without one. libnss-extrausers reads a
# second passwd file from /var/lib/extrausers, which points at /tmp, where the
# entrypoint writes a line for the running uid. No environment variable is
# needed, so it works in every process, sandboxed workflow scripts included.
RUN apt-get update \
 && apt-get install -y --no-install-recommends libnss-extrausers \
 && rm -rf /var/lib/apt/lists/* \
 && sed -i -E 's/^(passwd|group):([[:space:]]+)files$/\1:\2files extrausers/' /etc/nsswitch.conf \
 && grep -qE '^passwd:[[:space:]]+files extrausers$' /etc/nsswitch.conf \
 && rm -rf /var/lib/extrausers && ln -s /tmp/extrausers /var/lib/extrausers
# The launcher runs the container as your uid, read-only; agents can write
# only /tmp, /scratch and their run journals.
USER 10001
WORKDIR /repo
ENV HOME=/tmp/home \
    JAIPH_RUNS_DIR=/runs \
    JAIPH_SERVE_EXPOSE_DOCS=false
EXPOSE 5247
ENTRYPOINT ["/opt/factory/worker-entrypoint.sh"]
