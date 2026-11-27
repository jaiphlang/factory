#!/usr/bin/env bash
# Agent worker entrypoint. Serves the workflows from the read-only clone at
# /repo. Agents can write to /scratch (throwaway clones), /runs (the run
# journal), and /tmp; nothing else.
set -euo pipefail

: "${JAIPH_SERVE_TOKEN:?JAIPH_SERVE_TOKEN is required: the control plane authenticates with it}"

# The control plane names the entry file (its "flows" setting); the default
# is where init puts the workflows. When the clone's workflows do not load,
# it names the last good ones, mounted read-only at /last-good.
entry="${FACTORY_ENTRY:-/repo/.jaiph/factory/flows/factory.jh}"
[ -f "$entry" ] || { echo "worker: $entry is missing; mount the factory's clone at /repo" >&2; exit 1; }

# Stage files choose their agent per step in their own config blocks; Jaiph
# applies agent.backend and the agent flags from an imported module only
# with these set (server/workers/commands.mjs sets them for local workers).
export JAIPH_AGENT_BACKEND_IMPORT_UNLOCK=1
export JAIPH_AGENT_CLAUDE_FLAGS_IMPORT_UNLOCK=1
export JAIPH_AGENT_CURSOR_FLAGS_IMPORT_UNLOCK=1

mkdir -p "$HOME"
# The mounts belong to the host user; tell git that is expected.
git config --global --add safe.directory '*'

if [ "${FACTORY_DEMO:-}" = "1" ]; then
  # Stand-in agent: Jaiph's cursor backend in custom-command mode.
  export JAIPH_AGENT_BACKEND=cursor
  export JAIPH_AGENT_COMMAND=/opt/factory/demo/fake-agent
  : "${FACTORY_USAGE_CMD:=python3 /opt/factory/demo/fake-usage /scratch/demo-usage-percent}"
fi

oauth="CLAUDE_CODE_OAUTH_TOKEN="
if [ -n "${CLAUDE_CODE_OAUTH_TOKEN:-}" ]; then oauth="CLAUDE_CODE_OAUTH_TOKEN"; fi

# Tracker tokens and the factory's API stay on the host: a schedule that
# needs them runs with "worker": "host", so their keys are granted empty. The keys are "grants" in contract.json, which
# the landing check loads new workflows with; a test keeps the two equal.
grants=(
  --env FACTORY_SCRATCH=/scratch
  --env FACTORY_JAIPH=jaiph
  --env FACTORY_CONTRACT=/opt/factory/contract.json
  --env "FACTORY_USAGE_CMD=${FACTORY_USAGE_CMD:-}"
  --env FACTORY_CURSOR_CMD=
  --env "$oauth"
  --env GITHUB_TOKEN=
  --env FACTORY_GITHUB_API=
  --env FACTORY_CHAOS_CMD=
  --env FACTORY_API=
)
# Keys the workflows declare that this entrypoint does not grant: workflows
# in the clone can be newer than this installation. Granted empty, so the
# worker starts and no value reaches the flow.
for key in ${FACTORY_DECLARED_ENV:-}; do
  case " ${grants[*]} " in
    *" $key="* | *" $key "*) ;;
    *) grants+=(--env "$key=") ;;
  esac
done
cd /repo
exec jaiph serve --host 0.0.0.0 --port 5247 --workspace /repo "${grants[@]}" "$entry"
