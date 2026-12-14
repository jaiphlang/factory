# Configuration

**Summary.** Behaviour comes from `.jaiph/factory/factory.json` in the repository, with `state/local.json` on this machine over it. Paths, isolation and credentials come from the environment. This page is the owner of every key and variable. What an update does to this file, the ledger and the workflows is on [Updating the factory](updating.md). Procedures: [Operating the factory](operations.md). Theme and background: [Appearance](appearance.md). Restarting: [Running the factory](running.md).

Behaviour comes from `.jaiph/factory/factory.json` in the repository (or `FACTORY_CONFIG`). It is read at start.

```json
{
  "base_branch": "main",
  "check": "npm ci && npm test",
  "policy": {
    "min_safety": 8,
    "auto_land": "low",
    "auto_land_max_lines": 200,
    "sensitive_paths": ["deploy/", "migrations/"],
    "usage_gate": true,
    "max_agents": 4,
    "max_parallel_builds": 1,
    "check_batch": 5,
    "max_runs_per_day": 256,
    "max_review_fixes": 2,
    "min_confidence": 7,
    "min_quality": 7,
    "rebuild_below_quality": 5,
    "stall_minutes": 60,
    "pause_grace_minutes": 5
  },
  "schedules": [
    { "id": "security", "def": "security_audit", "cron": "0 2 * * *",
      "args": { "profile": "quick", "budget": "12", "scope": "whole repository" } },
    { "id": "docs", "cron": "30 1 * * *", "def": "docs_parity", "args": { "docs_paths": "docs" } }
  ],
  "context": [
    { "name": "chaincode", "path": "~/work/chaincode" },
    { "name": "sdk", "url": "git@gitlab.com:acme/sdk.git", "branch": "main" },
    { "name": "web", "child": "web" }
  ],
  "children": [
    { "id": "web", "url": "http://127.0.0.1:7434", "token_env": "WEB_FACTORY_TOKEN" }
  ],
  "worker_image": "registry.example/team/worker:1",
  "worker_host": "build@box",
  "worker_ssh": ["-p", "2222", "-i", "~/.ssh/factory_worker"],
  "ship_env": ["DEPLOY_TOKEN"],
  "run_retention_days": 14,
  "run_archive_max_gb": 50,
  "run_archive_delete": false,
  "parent": { "url": "http://127.0.0.1:7432", "token_env": "TOP_FACTORY_TOKEN" }
}
```

The Settings, Schedules and Resources pages edit this file when you save to the repository. Each such change is validated as a whole file and committed to `.jaiph/factory/factory.json` in the factory's clone (ship it like other landed work), then loaded at once. Settings an older factory stored in its ledger are moved into the file on the next start. Child factories added on the Factories tab carry tokens and stay in the ledger. Saving to this machine does not commit; see [This machine](#this-machine).

Pause is a Settings control. Appearance (theme and background) is kept in this browser: [Appearance](appearance.md).

| Key | Meaning |
|---|---|
| `flows` | Directory, inside the repository, whose `factory.jh` the factory serves (default `.jaiph/factory/flows`). Point it at workflows you keep elsewhere, so there is one copy. A patch that changes them always needs a human and is validated when it lands; see [workflows](workflows.md#editing-workflows). |
| `check` | Has no default. While it is empty the factory starts but builds nothing. |
| `policy.min_safety` | Lowest safety accepted without a human, for plan approval and for landing without you (1-11, default 8). The gate is the safety scorer's `passingScore`; this key only raises it, and 11 stays here ([the scorer files](scores.md#the-scorer-files)). Safety is an integer from 1 (authentication, secrets, CI, dependencies, migrations, contract changes, deletions) to 10 (docs, tests, an isolated fix), rated by triage on [the safety scorer](scores.md#the-scorer-files); a plan or patch below the minimum waits for you. 11 reviews everything, 1 reviews nothing. An older `policy.risk_threshold` T is read as `min_safety` 11 − T (3 is 8), and the start log says so once; Settings writes `min_safety` only. An older `plan_approval` value is read as a minimum: `always` is 11, `risky` is 8, `never` is 1. |
| `policy.auto_land` | `low` or `off` (default `low`): lets a patch at or above the minimum safety land without a human; `off` always waits for you. See [the pipeline](gates.md#when-a-patch-lands-without-you). An older `policy.auto_merge` is still read when `auto_land` is absent, and the start log says so once; when both are set, `auto_land` is used. Settings writes `auto_land` only. A later release stops reading the old name. On update it is renamed in one commit ([migrations](updating.md#migrations)). |
| `policy.auto_land_max_lines` | Largest patch, in changed lines, that may land without you (positive integer, default 200). An older `policy.auto_merge_max_lines` is read the same way, and Settings writes `auto_land_max_lines` only. |
| `policy.sensitive_paths` | Path prefixes whose changes never merge automatically, such as `deploy/` (list, default none). |
| `policy.max_agents` | How many agent runs go at once, shared by every stage: by priority, then stage in turn, then age (positive integer, default 4; [What runs at once](capacity.md#what-runs-at-once)). The worker takes it at start, so a change applies after a restart; `FACTORY_MAX_CONCURRENT` (below) overrides it, and Settings says so. |
| `policy.max_parallel_builds` | Optional cap on builds alone, within `max_agents` (positive integer, default 1); reviews and merges are not counted. Settings warns when it is above `max_agents`, which it can never reach. |
| `policy.check_batch` | How many approved patches Integrate takes together, with one run of the check command (positive integer, default 5); when it fails, bisection in the same run finds the failing patch and the ones before it still land ([Checking and landing](checking-and-landing.md#checking-and-landing)). 1 integrates each patch alone. An older `policy.merge_batch` is still read as `check_batch` when `check_batch` is absent; when both are set, `check_batch` is used. Settings writes `check_batch` only. |
| `policy.max_review_fixes` | How many times a patch the reviewing agent rejects goes back to build with its notes before a human decides (default 2); 0 turns it off. |
| `policy.min_confidence`, `policy.min_quality`, `policy.rebuild_below_quality` | Lowest builder confidence that may land without a human (`min_confidence`, 0-10, default 7). The gate for `min_confidence` and `min_quality` is the `passingScore` of their scorer files; these keys only raise it, and Settings saves a new minimum into the file ([the scorer files](scores.md#the-scorer-files)). Below it the patch waits for you, and when the builder's doubt is about the requirements the issue asks you first. `min_quality` (0-10, default 7) is the same for the reviewer's quality. `rebuild_below_quality` (0-10, default 5, at most `min_quality`) sends a patch the reviewer scores below it back to build, within `max_review_fixes`. 0 turns each off. Settings saves the three together, so a pair that is only valid together (lowering both quality values, say) saves in one change. What the scores are: [Scores](scores.md). |
| `policy.stall_minutes` | How long a run in flight may show no sign of life before the [watchdog](watchdog.md) flags it as stalled and hands it to [Dr. Watson](watchdog.md#the-doctor) (positive integer, default 60): while its agent is at work, no output and no jaiph heartbeat reporting that much silence; otherwise, no new event in its journal (heartbeats do not count). [How liveness is judged](watchdog.md#how-liveness-is-judged) has the rules. Work waiting with nothing running for as long is flagged too. The default is high while the output-based check proves itself. |
| `policy.pause_grace_minutes` | How long the watchdog waits after the machine slept before it checks for stalls again (zero or a positive integer, default 5); a run's silence then counts from the end of that wait. 0 checks again at once. On a laptop the factory pauses while the machine sleeps: [When the machine sleeps](watchdog.md#when-the-machine-sleeps). |
| `policy.usage_gate` | Turns the capacity check on or off (`true` or `false`, default `true`); nothing else is accepted. Which agents run which work, up to what usage, and each stage's time budget are not configured here: they are named constants in the workflows' `lib/agents.jh` (see [workflows](workflows.md#agents-tiers-and-effort) and [time budgets](capacity.md#capacity-gate)). An older `usage_threshold` is ignored. Prompt retries when a backend keeps failing: [Capacity gate](capacity.md#capacity-gate). |
| `policy.auto_update`, `policy.max_drift_minutes` | An older value is accepted and ignored. Nothing ships by itself after a landing; [Ship](checking-and-landing.md#where-the-work-lands) does. The automatic update has its own top-level key, `auto_update`, below. On update, `policy.max_drift_minutes` is removed from this file in one commit ([migrations](updating.md#migrations)). |
| `update_check` | `true` or `false`; on when the key is omitted. Turns the daily release check on or off. `false` sends no request, and the demo never sends one. Otherwise the check is one GET of GitHub Releases for `jaiphlang/factory` with two headers: `Accept` and `User-Agent: jaiph-factory/<version>` (or `jaiph-factory`). No id, path, repository name or token is sent. Details, and the npm registry check, are in [The release check](updating.md#the-release-check) and [An npm install](updating.md#an-npm-install). Every release from the first one on publishes the worker image pin (`worker-image.json`) that Update pulls under Docker isolation. |
| `auto_update` | Off unless this top-level key is exactly `"patch"`; any other value, and the old `policy.auto_update`, is not consent. Applies a newer patch of the same major.minor on a supervised release install, only when no run is in flight, and only after the release proves who built it. A minor or major release is never applied. With `update_check: false` nothing is requested, so nothing is applied. Sends nothing beyond the release check and the downloads of its files; verification fails closed. See [Automatic patch updates](updating.md#automatic-patch-updates). |
| `policy.build_floor_percent` | An older value is accepted and ignored, with one note in the log at start: no slot is kept for builds any more. On update it is removed from this file in that same commit. |
| `build_check`, `policy.max_parallel_checks` | An older value is accepted and ignored, with one note in the log at start. Build never runs the full check, so there is no mode to choose and no check slot to wait for: it runs the tests the change can affect, and Integrate runs `check` once on the tree that lands ([Where the check command runs](capacity.md#what-runs-at-once)). |
| `policy.max_runs_per_day` | Caps agent runs in any 24 hours; Dr. Watson's runs count (default 256, both in the engine, `server/workspace/config.mjs`, and in the `factory.json` that `init` writes from `factory.config.json`). Settings takes any positive integer. |
| `base_branch` | Defaults to the branch your checkout is on when the factory first starts. |
| `commit_author` | The author of each commit Integrate lands, as `"Name <email>"` (default `Jaiph Factory <no-reply@jaiph.org>`). The factory is always the committer, and a submitted patch keeps its own author. The subject and trailers are in [the contract](contract.md#conventions). |
| `schedules` | Each runs a def of the workflows (`def` with `args`) on a five-field `cron` in the server's local time zone, on the agent worker unless `"worker": "host"`. The keys, the two workers, the API that adds, changes and removes them, and the shipped examples are in [Schedules](schedules.md). |
| `run_retention_days` | How long a finished run stays in the runs directory before it moves to the [run archive](ledger.md#the-run-archive), at start and then daily (positive integer, default 14). Runs in flight, runs of an open issue and each schedule's last run stay whatever their age. |
| `run_archive_max_gb` | Caps the archive (positive number, default none). Over it, the oldest days are compressed, one `tar.gz` per day; nothing is deleted. Without it the archive only grows. |
| `run_archive_delete` | `true` or `false` (default `false`): lets the oldest compressed days be deleted once every day is compressed and the archive is still over `run_archive_max_gb`. It is never implied by the cap; each deletion is an Activity entry. |
| `project` | Project name shown in the UI. Default: the basename of the workspace. `FACTORY_PROJECT`, when set, wins over it. |
| `docs_paths` | Space-separated list of files and directories where the docs live (default `README.md docs/`). The factory uses it to decide whether a patch is docs-only and which docs tests to run. It does not set what the docs audit reads: the audit (`docs_parity`) takes its own `docs_paths` argument in `schedules[].args`, as in the `docs` schedule above. |
| `context` | Related repositories agents may read but never change: a local `path` (`~` and paths relative to the repository work) or a git `url`, and an optional `branch` (default: the source's default branch). The factory keeps its own checkout of each under `state/context/<name>` at the newest commit of that branch, so uncommitted work in a local path is not seen. It refreshes them at start, every 15 minutes, and from the Resources page, where they are also added, edited and removed; a change is checked out at once, without a restart, and entries the page did not touch stay as written. Triage, build and review get the list in their prompts. A `url` is cloned on the host with your git credentials; the page has no credential fields and refuses a URL that carries a user or password. Prefer a local `path`. |
| `context[].child` | Instead of a path or url, names a **sibling child factory**, by the id its parent uses. It is declared here and never inferred from the tree. The factory asks its parent for that sibling's [landed snapshot](isolation.md#sibling-clones), which is the sibling's newest landed commit, not its live clone and not only your pushed branch. The snapshot is mounted when the sibling is on this machine. An unknown or unreachable sibling, or one on another host, is left unmounted with a plain note; the build still runs. On the Resources page, write the source as `child:web`. |
| `connectors` | No longer read: tracker issues come in through an import flow such as [the GitHub import](schedules.md#the-github-import-and-write-back). An old list is left in the file, unmigrated, and the start log says so. |
| `accounts` | Optional. Sign-in with GitHub and roles, off unless `accounts.github` is set; see [Accounts](#accounts). `github.client_id`, `users` (login to role), `teams` (`org/team-slug` to role), `public_url` and `trusted_proxies`. Client secret: `FACTORY_GITHUB_CLIENT_SECRET` or the file `github-client-secret` in the state directory (`FACTORY_STATE`), never in this file; full setup in [accounts.md](accounts.md). |
| `children` | Experimental. Child factories this one can delegate issues to (see [the pipeline](pipeline.md#delegating-to-a-child-factory)): each has an `id`, a `url` and a `token_env`, the name of the environment variable that holds the child's [UI token](#the-ui-token). See [child factories in factory.json](factories.md#child-factories-in-factoryjson). |
| `worker_image` | Image agents run in under Docker isolation, set from Settings or here: one image reference (letters, digits, `.`, `_`, `/`, `:`, `@`, `-`, starting with a letter or digit). The effective value (this machine, else this file) wins over `FACTORY_WORKER_IMAGE` and takes effect at the next start; see [isolation](isolation.md#the-worker-image). |
| `worker_host` | Optional, experimental. Runs the agent worker on another machine over ssh: `host` or `user@host`, one ssh argument that cannot start with `-`. Without it nothing changes and ssh is never used. See [the remote agent worker](isolation.md#a-remote-agent-worker-over-ssh-experimental). |
| `worker_ssh` | Optional, experimental. A list of extra ssh arguments, one per entry, from a short allowed set. See [the remote agent worker](isolation.md#a-remote-agent-worker-over-ssh-experimental). |
| `ship_env` | Credentials from this factory's own environment that a custom ship flow may use (a list of environment variable names, default none). Only the host's `ship` run receives the values; see [Shipping](workflows.md#shipping). |
| `parent` | Optional, experimental. The factory this one is a child of, so the [Factories tab](factories.md) can show the tree above it: the parent's `url` and `token_env`, with the same rules as a child. It is read for the tree and for the merge policy, and it is never started or stopped from here. A child's merge policy only tightens its parent's: [The parent](factories.md#the-parent). |

Environment:

| Variable | Meaning |
|---|---|
| `FACTORY_WORKSPACE` | Repository to work on (or `--workspace`). |
| `FACTORY_ISOLATION` | `host` or `docker` (or `--isolation`). |
| `CLAUDE_CODE_OAUTH_TOKEN` | Claude credential, handed to the agent worker. Required under Docker isolation; a stored `claude` login works only with `--isolation host`. See [Agent credentials](isolation.md#agent-credentials). |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` | Agent credentials, honoured when set. Handed to the agent worker like the other agent credentials; see [Agent credentials](isolation.md#agent-credentials). |
| `FACTORY_PORT`, `FACTORY_HOST` | UI address. Default `127.0.0.1:7433`. `FACTORY_PORT` can also be set with `--port`. |
| `FACTORY_TOKEN` | UI and API token; wins over the stored one. `off` runs without a token, on loopback only. See [the UI token](#the-ui-token). |
| `FACTORY_PUBLIC_HOSTS` | Extra `Host` values to accept, comma separated (for a reverse proxy name). |
| `FACTORY_STATE` | The ledger, the clone, scratch space, the [UI token](#the-ui-token), [this machine's settings](#this-machine) (`local.json`), the run archive, and the last good workflows (`workflows.json`, `last-good/`; see [the pipeline](pipeline.md#when-the-workflows-do-not-load)). Default `<workspace>/.jaiph/factory/state`. |
| `FACTORY_RUNS` | Runs directory. Default `<workspace>/.jaiph/runs`. |
| `FACTORY_LEDGER` | Where the ledger is kept: `files` (the default, [the ledger](ledger.md)); `sqlite`, one `ledger.db` in the ledger's directory, which needs Node 22.5 or later; or `postgres`, which needs the optional `pg` package (`npm install`). Unset, the factory opens the ledger where `kept-in.json` says it is; set to another backend, it refuses to start. Change backends with `jaiph-factory ledger move --to <backend>` ([moving a ledger](ledger.md#moving-a-ledger-between-backends)). See [Decision: ledger store](ledger-store.md). |
| `FACTORY_LEDGER_URL`, `FACTORY_LEDGER_SCHEMA` | Postgres: the `postgres://` connection string, and the schema this factory's tables live in. The default schema is named after the ledger's directory, so factories sharing a database stay apart. |
| `FACTORY_LEDGER_GUARD`, `FACTORY_LEDGER_GUARD_LOG` | What happens to a change made to an issue outside the store, or a ledger write nobody awaits: `warn` (the default) lets it through and logs where; `throw` refuses it (`npm test` and the chaos run); `record` appends its place to the `_LOG` file; `allow` says nothing. [Decision: ledger store](ledger-store.md#read-only-views-and-update). |
| `FACTORY_WORKER_IMAGE`, `JAIPH_RUNTIME`, `FACTORY_WORKER_MEMORY` | Docker mode: the worker image when `worker_image` is not set, the base image the default image is built from (set, it also skips the [released image](releases.md#the-worker-image-of-a-release)), and a memory limit. [Sizing Docker](isolation.md#sizing-docker). |
| `FACTORY_WORKER_RUNS` | Docker mode: `api` (default), the agent container keeps its runs and the factory copies them through the worker's API; `mount`, the runs directory is shared read-write as before. A temporary fallback. [Isolation](isolation.md#how-the-factory-reads-an-agents-runs). |
| `FACTORY_SUPERVISED` | `1` when something starts the factory again after it exits with status 75. The launcher sets it for the process it runs, together with `FACTORY_LAUNCHED=1`, which only it sets and which turns on Update. Set `FACTORY_SUPERVISED=1` yourself only to run the factory without the launcher under a supervisor of your own; Update is then off ([Operating the factory](operations.md#run-the-factory-under-a-supervisor)). See [Restarting](running.md#restarting). |
| `FACTORY_UPDATE_DEADLINE` | Seconds a release update has to answer `GET /healthz` before the launcher rolls it back. A whole number from 1 to 99999. Default 120. See [Rollback](updating.md#rollback). |
| `FACTORY_JAIPH` | Jaiph command. Default `jaiph`. |
| `FACTORY_CONFIG` | Path of a `factory.json` to read in place of the repository's own. Settings and Schedules cannot write to it. |
| `FACTORY_PROJECT` | Project name. Default: the basename of the workspace; wins over `project` in `factory.json`. |
| `FACTORY_TICK_MS` | Scheduler tick in milliseconds. Default `5000`. |
| `FACTORY_TICK_HUNG_MS` | How long one tick may run before the factory restarts itself, in milliseconds. Default `900000` (15 minutes). See [crashes and hangs](operations.md#crashes-and-hangs). |
| `FACTORY_GIT_TIMEOUT_MS` | How long one git command in the factory's clone may run before it is killed, in milliseconds. Default `600000` (10 minutes). Keep it below `FACTORY_TICK_HUNG_MS`. |
| `FACTORY_MAX_CONCURRENT` | Agent runs at once, in place of `policy.max_agents`, for older setups. Unset by default. Settings shows when it overrides the saved value. |
| `FACTORY_USAGE_CMD` | Command that prints usage, in place of `claude -p "/usage"`. It runs on the host with the stored `claude` login, because a `claude setup-token` token cannot see the plan's usage. Without a stored login, set this or turn the capacity check off. |
| `CURSOR_API_KEY` | Cursor credential, for the Cursor agents in `lib/agents.jh`. Handed to the agent worker; required under Docker isolation, where a stored login is not visible. See [Agent credentials](isolation.md#agent-credentials). |
| `FACTORY_CURSOR_CMD` | Command whose exit status says whether Cursor can log in, in place of `cursor-agent models`. Used only when `CURSOR_API_KEY` is not set. |
| `FACTORY_SHIPPED_FLOWS` | The workflows a worker serves for the host defs when none of the repository's load (`flows/` of this installation by default). The tests point it at their stub set. |
| `FACTORY_CHAOS_CMD` | Command the `chaos_check` schedule runs in place of `node chaos/run.mjs` ([chaos](chaos.md#as-a-schedule)). |
| `FACTORY_GITHUB_CLIENT_SECRET` | GitHub OAuth client secret when accounts are on; else the file `github-client-secret` in the state directory (`FACTORY_STATE`); never in `factory.json`. See [Accounts](#accounts) and [Turning accounts on](accounts.md#turning-accounts-on). |
| `GITHUB_TOKEN`, `FACTORY_GITHUB_API` | The GitHub import example: token (else a logged-in `gh` is used) and API address. Only a host schedule that lists them in its `env` receives them ([per-schedule environment](schedules.md#per-schedule-environment)). |
| `GITLAB_TOKEN`, `FACTORY_GITLAB_API` | The [GitLab import](schedules.md#the-gitlab-import-and-write-back) example: token and API address (default `https://gitlab.com/api/v4`). Granted the same way. |

**What the workflows are granted.** A workflow script or prompt sees an environment value only for a key it declares (`use KEY`) and the workers grant. See [Workflows](workflows.md#the-convention-a-workflow-set-must-keep).

**Startup and tick errors.** Errors are explained in one sentence with the raw text behind Details, and one that repeats opens a single issue ([pipeline](pipeline.md#plain-error-messages)). For a missing flow env grant, the sentence names the key: add it to the worker grants, or remove the `use` from the flow.

**A worker that cannot start** does not stop the factory. See [A worker that cannot start](watchdog.md#a-worker-that-cannot-start).

The UI and API are guarded even on loopback. See [Authentication and guards](api.md#authentication-and-guards). A non-loopback bind requires a token.

Restart, a supervisor, the worker image, and adding a child: [Operating the factory](operations.md).

## This machine

`factory.json` is the shared default. `state/local.json`, beside the token in the state directory, is this machine's overlay. The state directory is gitignored, so the file is not committed, and it is not mounted into the agent container. A missing file means no overrides.

Policy keys in the overlay replace those keys one by one. Lists and every other value replace the repository's value. The running configuration is the repository file with this file on top, checked by the same rules, including the refusal of a token in the file. Unknown keys and bad values are refused with the same messages. A file that is not JSON stops the start with one sentence.

Settings shows, on each value it edits, whether it comes from this machine or the repository. Save to this machine writes the overlay, applies at once, and does not commit. Save to the repository commits `factory.json` and leaves an overlay in place until Reset. Reset drops that key from the overlay so the repository value applies. Repository saves and the move of old ledger settings read and write `factory.json` only, then the overlay is applied again, so a local value never becomes the committed default. When `FACTORY_CONFIG` makes `factory.json` not writable, a repository save is refused and a machine save still works.

Agent slots, builds at once, minutes before a stall, runs per day, the usage gate, and the worker image preselect this machine. Other fields preselect the repository. A worker image change still waits for a restart. Schedules and related repositories have no picker; a value set in the overlay still shows on Status and Help. An overlay that loosens landing (a lower minimum safety, landing without you switched on, a larger line cap, a sensitive path the repository names that this machine drops, or a lower confidence or quality floor) is listed on the Floor. Status and Help show the effective values and every overridden key.

## The UI token

Every API call needs the token (all routes: [HTTP API](api.md)), as a bearer header (`authorization: Bearer <token>`) or the cookie `POST /api/login` sets; the UI asks for it. It is compared in constant time.

| Case | Meaning |
|---|---|
| Stored by init | `jaiph-factory init` (and `demo`) writes a random token to `token` in the state directory (`FACTORY_STATE`), readable by its owner only (`0600`). It is never in `factory.json`, the repository or the clone the agent container mounts. A second init keeps it; to replace it, delete the file and run init again. |
| The login link | The first start with a new stored token logs `open http://127.0.0.1:7433/#token=… to sign in`. The token is in the fragment, which the browser never sends to the server or in a `Referer`; the page posts it to `/api/login` and removes it from the address bar. Later starts log only where the file is. Nothing else logs the token, and no API answer, `/api/status` and settings included, contains it. |
| `FACTORY_TOKEN` | Set to a value wins over the stored token, and is never logged. An empty value counts as unset. |
| `FACTORY_TOKEN=off` | Runs without a token, on loopback only (a non-loopback `FACTORY_HOST` refuses to start). Every start logs a warning, and the UI shows a banner. |
| No token at all | An install from before init stored one keeps working, with a warning in the log and a banner with **Set a token**. It stores a token like init's, prints its login link, records it in Activity, and the UI asks you to sign in again with it; `/api/status` says which case applies in `auth_mode` (`env`, `stored`, `off`, `none`). |

The bind stays loopback (`127.0.0.1`) unless `FACTORY_HOST` says otherwise. Calls between factories are unchanged: a parent sends a child's UI token from `token_env` or the Factories tab ([decision](factory-auth.md)); for a child set up by init, that is the token in the child's state directory.

## Accounts

By default the [UI token](#the-ui-token) is the only identity: one admin. A team can instead turn on accounts: people sign in with GitHub, and each has a role. The token-only setup keeps working unchanged. [Accounts, roles and attribution](accounts.md) has the overview and who each write is recorded as. With accounts on, `FACTORY_TOKEN` stays an admin for calls between factories, and `POST /api/login` answers `401` when there is no token.

```json
"accounts": { "github": { "client_id": "Iv1.0123456789abcdef" }, "users": { "octocat": "admin" }, "teams": { "my-org/reviewers": "approver" } }
```

| Role | May |
|---|---|
| `viewer` | Read everything. |
| `approver` | Also approve a plan or a patch, request changes, answer, comment, reject, file an issue, attach an image, cancel an issue, and ask the assistant (it spends run budget). |
| `admin` | Also change settings, workflows, schedules and children, undo, set a token, cancel a run, pause, ship, sync, restart, and end all sessions. Any write not listed here needs `admin`. |

The table is `server/core/roles.mjs`; API tokens use the same table ([API tokens](api-tokens.md)). A login that is not in `users` and not in a mapped team has no access, and a person outside every mapped organisation or team is refused at sign-in. A person in several places gets the highest role.

Put the client secret in `FACTORY_GITHUB_CLIENT_SECRET` or in the file `github-client-secret` in the state directory (`FACTORY_STATE`), never in `factory.json`. Full setup: [Turning accounts on](accounts.md#turning-accounts-on).

On a server, set `public_url` to the address people use. The callback then uses it, and its host is accepted as a `Host`. Behind a proxy that ends https, name the proxy in `trusted_proxies` (its address, or `loopback`): the cookie is `Secure` when the request came over https, directly or through `X-Forwarded-Proto` from such a proxy. Both are off by default. On plain `http` (a local factory) the cookie has no `Secure`, since a browser would not send it back.

Sessions live in the factory's memory, so a restart signs everyone out. The cookie is `HttpOnly` and `SameSite=Lax`. The sign-in `state` is single-use and tied to the browser that asked; a failed sign-in (cancelled, expired, wrong account) returns to the sign-in screen with one sentence. **Sign out** in the top bar ends the session on the server, and an admin can end all sessions in Settings. A role is checked again on every write: a login removed from `users`, or a person removed from a team, is refused on the next write, and a read follows within a minute. If GitHub cannot be reached, writes by team members wait.

## Appearance

Theme and background are kept in this browser. See [Appearance](appearance.md).

## Restarting

A restart after Ship is a step the repository adds to `main` in `flows/ship.jh`. It is not an automatic pull. See [Restarting](running.md#restarting).

## The factory's own code

The factory's own code runs from your checkout and changes only after a ship and a restart. See [The factory's own code](running.md#the-factorys-own-code) and [Operating the factory](operations.md#restart-the-factory).
