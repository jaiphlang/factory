# Configuration

**Summary.** Behaviour comes from `.jaiph/factory/factory.json` in the repository; paths, isolation and credentials come from the environment. This page is the owner of every key and variable.

Behaviour comes from `.jaiph/factory/factory.json` in the repository (or `FACTORY_CONFIG`). It is read at start.

```json
{
  "base_branch": "main",
  "check": "npm ci && npm test",
  "policy": {
    "risk_threshold": 3,
    "proposals": "manual",
    "auto_merge": "low",
    "auto_merge_max_lines": 200,
    "sensitive_paths": ["deploy/", "migrations/"],
    "usage_gate": true,
    "usage_threshold": 90,
    "max_parallel_builds": 1,
    "max_runs_per_day": 80,
    "max_review_fixes": 2,
    "fallback": "cursor",
    "fallback_models": { "sonnet": "gpt-5", "opus": "sonnet-4-thinking" }
  },
  "schedules": [
    { "id": "security", "def": "security_audit", "cron": "0 2 * * *",
      "args": { "profile": "quick", "budget": "12", "scope": "whole repository" } }
  ],
  "context": [
    { "name": "chaincode", "path": "~/work/chaincode" },
    { "name": "sdk", "url": "git@gitlab.com:acme/sdk.git", "branch": "main" }
  ]
}
```

- `check` is required. It can also be set on the Settings page; that setting is stored in the ledger and overrides the file, as do the gates and each schedule's cron and on/off switch.

The page background gradient is set on the Settings page under Appearance. It is kept in this browser only (`localStorage`, key `jaiph-background`), not in the ledger; invalid stored values are ignored and the jaiph.org gradient shows.
- `policy.risk_threshold` (0-10, default 3) is the highest risk accepted without a human, for plan approval and for automatic merging. Risk is an integer from 1 (docs, tests, an isolated fix) to 10 (authentication, secrets, CI, dependencies, migrations, contract changes, deletions); a plan or patch above the threshold waits for you. 0 reviews everything, 10 reviews nothing. An older `plan_approval` value is read as a threshold: `always` is 0, `risky` is 3, `never` is 10.
- `policy.max_review_fixes` (default 2) is how many times a patch the reviewing agent rejects goes back to build with its notes before a human decides; 0 turns it off.
- The model and effort of each issue are not configured here: triage chooses them (see [workflows](workflows.md#model-and-effort-per-issue)). Issues without a choice, such as workflow edits, use the agent's defaults.
- `policy.max_runs_per_day` (default 80) caps agent runs in any 24 hours. Settings takes any positive integer.
- `policy.fallback` (`off` or `cursor`, default `off`) decides what happens while the Claude usage gate holds: wait, or continue with Cursor (see [the usage gate](pipeline.md#claude-usage-gate)). `policy.fallback_models` maps triage's model choice to Cursor model names (from `cursor-agent models`); an empty name lets Cursor pick its default. Both are on the Settings page.
- `base_branch` defaults to the branch your checkout is on when the factory first starts.
- `cron` uses five fields in the server's local time zone.
- `context` lists related repositories agents may read but never change: a local `path` (`~` and paths relative to the repository work) or a git `url`, and an optional `branch` (default: the source's default branch). The factory keeps its own checkout of each under `state/context/<name>` at the newest commit of that branch, so uncommitted work in a local path is not seen. It refreshes them at start, every 15 minutes, and from the Settings page. Triage, build and review get the list in their prompts. A `url` is cloned on the host with your git credentials.

Environment:

| Variable | Meaning |
|---|---|
| `FACTORY_WORKSPACE` | Repository to work on (or `--workspace`). |
| `FACTORY_ISOLATION` | `host` or `docker` (or `--isolation`). |
| `CLAUDE_CODE_OAUTH_TOKEN` | Claude credential. Without it the stored `claude` login is used (host mode only). |
| `CURSOR_API_KEY` | Cursor credential for the fallback. Required under Docker isolation; in host mode a stored `cursor-agent login` also works. Only the Cursor worker gets it. |
| `FACTORY_PORT`, `FACTORY_HOST` | UI address. Default `127.0.0.1:7433`. |
| `FACTORY_TOKEN` | UI and API token. Required off loopback. |
| `FACTORY_PUBLIC_HOSTS` | Extra `Host` values to accept, comma separated (for a reverse proxy name). |
| `FACTORY_STATE` | The ledger, the clone and scratch space. Default `<workspace>/.jaiph/factory/state`. |
| `FACTORY_RUNS` | Runs directory. Default `<workspace>/.jaiph/runs`. |
| `FACTORY_WORKER_IMAGE`, `JAIPH_RUNTIME`, `FACTORY_WORKER_MEMORY` | Docker mode: the worker image, the base image to build it from, and a memory limit. |
| `FACTORY_JAIPH` | Jaiph command. Default `jaiph`. |
| `FACTORY_USAGE_CMD` | Command that prints usage, in place of `claude -p "/usage"`. It runs on the host with the stored `claude` login, because a `claude setup-token` token cannot see the plan's usage. Without a stored login, set this or turn the usage gate off. |
| `GITHUB_TOKEN`, `FACTORY_GITHUB_API` | GitHub connector: token (else a logged-in `gh` is used) and API address. |

The UI and API are guarded even on loopback: the `Host` header must match (stops DNS rebinding), cross-origin requests are refused, and writes must be JSON. A non-loopback bind requires `FACTORY_TOKEN`.
