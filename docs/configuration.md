# Configuration

**Summary.** Behaviour comes from `.jaiph/factory/factory.json` in the repository; paths, isolation and credentials come from the environment. This page is the owner of every key and variable. What an update does to this file, the ledger and the workflows is on [Updating the factory](updating.md).

Behaviour comes from `.jaiph/factory/factory.json` in the repository (or `FACTORY_CONFIG`). It is read at start.

```json
{
  "base_branch": "main",
  "check": "npm ci && npm test",
  "policy": {
    "risk_threshold": 3,
    "auto_merge": "low",
    "auto_merge_max_lines": 200,
    "sensitive_paths": ["deploy/", "migrations/"],
    "usage_gate": true,
    "max_agents": 4,
    "max_parallel_builds": 1,
    "max_parallel_checks": 2,
    "check_batch": 5,
    "max_runs_per_day": 40,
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
    { "id": "lint", "cron": "30 1 * * *", "command": "npm ci && npm run lint" }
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
  "ship_env": ["DEPLOY_TOKEN"],
  "run_retention_days": 14,
  "run_archive_max_gb": 50,
  "run_archive_delete": false,
  "parent": { "url": "http://127.0.0.1:7432", "token_env": "TOP_FACTORY_TOKEN" }
}
```

- `flows` (default `.jaiph/factory/flows`) is the directory, inside the repository, whose `factory.jh` the factory serves. Point it at workflows you keep elsewhere, so there is one copy. A patch that changes them always needs a human and is validated when it lands; see [workflows](workflows.md#editing-workflows).
- `check` has no default. While it is empty the factory starts but builds nothing.
- `build_check` (`affected` or `full`, default `affected`) is what Build runs at the end and on each repair. `affected` runs the tests the change can affect; `full` runs `check`, as before. Check always runs `check`, and nothing lands without it. An affected run does not take a `max_parallel_checks` slot; a fallback to the full check does. See [Where the check command runs](capacity.md#what-runs-at-once).
- **The Settings, Schedules and Resources pages edit this file, one to one.** Each change is validated as a whole file and committed to `.jaiph/factory/factory.json` in the factory's clone (ship it like other landed work), then loaded at once. Nothing is kept on the side: settings an older factory stored in its ledger are moved into the file on the next start. The one exception is child factories added on the Factories tab, which carry tokens and stay in the ledger.

Pause is a Settings control (the paused banner has Resume). The colour theme (light or dark) and the page background gradient are set under Appearance. Each theme has its own gradient, kept in this browser only (`localStorage` keys `jaiph-theme`, `jaiph-background` for light, and `jaiph-background-dark` for dark), not in the ledger; invalid stored values are ignored and that theme's default shows. Instead of the gradient you can choose an image file (up to 15 MB) under Appearance; it is downscaled to at most 1920×1080, re-encoded as JPEG and kept in this browser (`jaiph-background-image`, both themes), shown centred, fixed and covering the screen under a light veil. Remove brings the gradient back; a file that is not an image, is too large or does not fit in storage is rejected with a message and the current background stays.
- `policy.risk_threshold` (0-10, default 3) is the highest risk accepted without a human, for plan approval and for landing without you. Risk is an integer from 1 (docs, tests, an isolated fix) to 10 (authentication, secrets, CI, dependencies, migrations, contract changes, deletions); a plan or patch above the threshold waits for you. 0 reviews everything, 10 reviews nothing. An older `plan_approval` value is read as a threshold: `always` is 0, `risky` is 3, `never` is 10.
- `policy.auto_merge` (`low` or `off`, default `low`) lets a patch at or below the risk threshold land without a human; `off` always waits for you. See [the pipeline](gates.md#when-a-patch-lands-without-you).
- `policy.auto_merge_max_lines` (positive integer, default 200) is the largest patch, in changed lines, that may merge automatically.
- `policy.sensitive_paths` (list of path prefixes, default none) names paths whose changes never merge automatically, such as `deploy/`.
- `policy.max_agents` (positive integer, default 4) is how many agent runs go at once, shared by every stage: by priority, then stage in turn, then age ([What runs at once](capacity.md#what-runs-at-once)). The worker takes it at start, so a change applies after a restart; `FACTORY_MAX_CONCURRENT` (below) overrides it, and Settings says so.
- The workers run prompts with jaiph's retry schedule shortened to 15 seconds, then 1 minute (`JAIPH_PROMPT_RETRY_DELAYS`). An agent backend that keeps failing, as at a usage limit, then fails the run within about a minute and a quarter, and the factory puts it back in line for an agent with capacity, instead of jaiph waiting up to two hours between attempts.
- `policy.max_parallel_builds` (positive integer, default 1) is an optional cap on builds alone, within `max_agents`; reviews and merges are not counted. Settings warns when it is above `max_agents`, which it can never reach.
- `policy.max_parallel_checks` (positive integer, default 2) is how many full checks (`check`) run at once across the factory: Build when it runs that command (`build_check` is `full`, or an affected selection that is not trusted) and the repair reruns of that command, the Check stage, and a conflict resolution. Build's affected tests do not take a slot. A check that finds every slot taken waits, and says so ([where the check command runs](capacity.md#what-runs-at-once)); the tests an agent runs during its work are not limited. Each check gets `FACTORY_CHECK_CPUS`, the machine's CPUs divided by this limit (at least 1), for its own parallelism: two checks on 6 CPUs get 3 each.
- `policy.check_batch` (positive integer, default 5) is how many waiting patches the lane replays and checks together, with one run of the check command; when it fails, bisection finds the failing patch ([batches](capacity.md#what-runs-at-once)). 1 checks each patch alone.
- `policy.max_review_fixes` (default 2) is how many times a patch the reviewing agent rejects goes back to build with its notes before a human decides; 0 turns it off.
- `policy.min_confidence` (0-10, default 7) is the lowest builder confidence that may land without a human; below it the patch waits for you, and when the builder's doubt is about the requirements the issue asks you first. `policy.min_quality` (0-10, default 7) is the same for the reviewer's quality. `policy.rebuild_below_quality` (0-10, default 5, at most `min_quality`) sends a patch the reviewer scores below it back to build, within `max_review_fixes`. 0 turns each off. Settings saves the three together, so a pair that is only valid together (lowering both quality values, say) saves in one change. What the scores are: [Scores](scores.md).
- `policy.stall_minutes` (positive integer, default 60) is how long a run in flight may show no sign of life before the [watchdog](watchdog.md) flags it as stalled and hands it to the [doctor](watchdog.md#the-doctor): while its agent is at work, no output and no jaiph heartbeat reporting that much silence; otherwise, no new event in its journal (heartbeats do not count). [How liveness is judged](watchdog.md#how-liveness-is-judged) has the rules. Work waiting with nothing running for as long is flagged too. The default is high while the output-based check proves itself.
- `policy.pause_grace_minutes` (zero or a positive integer, default 5) is how long the watchdog waits after the machine slept before it checks for stalls again; a run's silence then counts from the end of that wait. 0 checks again at once.
- **On a laptop the factory pauses while the machine sleeps**, and so do its runs; they carry on after the wake, and the [watchdog](watchdog.md#when-the-machine-sleeps) does not take the sleep for a stall. To keep the work going, keep the machine awake while the factory runs, for example `caffeinate -i jaiph-factory start` on macOS.
- Which agents run which work, and up to what usage, is not configured here: it is in the workflows' `agents.jh` (see [workflows](workflows.md#agents-tiers-and-effort)). `policy.usage_gate` (`true` or `false`, default `true`) turns the capacity check on or off; nothing else is accepted. An older `usage_threshold` is ignored.
- An older `policy.auto_update` or `policy.max_drift_minutes` is accepted and ignored. Nothing ships by itself after a landing; [Ship](checking-and-landing.md#where-the-work-lands) does. A later automatic update follows the [upgrade manifest](updating.md), not this key. On update, `policy.max_drift_minutes` is removed from this file in one commit ([migrations](updating.md#migrations)).
- An older `policy.build_floor_percent` is accepted and ignored, with one note in the log at start: no slot is kept for builds any more. On update it is removed from this file in that same commit.
- `policy.max_runs_per_day` (engine default 80 in `server/workspace/config.mjs`; the `factory.json` that `init` writes, from `factory.config.json`, sets 40) caps agent runs in any 24 hours; the doctor's runs count. Settings takes any positive integer.
- `base_branch` defaults to the branch your checkout is on when the factory first starts.
- `schedules` each run a flow (`def` with `args`) or a shell `command` on a five-field `cron` in the server's local time zone. A command runs on the agent worker, in Docker isolation inside the container, never on the host worker. The keys, the API that adds, changes and removes them, and where a command runs are in [Schedules](schedules.md).
- `run_retention_days` (positive integer, default 14) is how long a finished run stays in the runs directory before it moves to the [run archive](ledger.md#the-run-archive), at start and then daily. Runs in flight, runs of an open issue and each schedule's last run stay whatever their age.
- `run_archive_max_gb` (positive number, default none) caps the archive. Over it, the oldest days are compressed, one `tar.gz` per day; nothing is deleted. Without it the archive only grows.
- `run_archive_delete` (`true` or `false`, default `false`) lets the oldest compressed days be deleted once every day is compressed and the archive is still over `run_archive_max_gb`. It is never implied by the cap; each deletion is an Activity entry.
- `project` is the project name shown in the UI. Default: the basename of the workspace. `FACTORY_PROJECT`, when set, wins over it.
- `docs_paths` (default `README.md docs/`) is the space-separated list of files and directories the docs audit reads.
- `context` lists related repositories agents may read but never change: a local `path` (`~` and paths relative to the repository work) or a git `url`, and an optional `branch` (default: the source's default branch). The factory keeps its own checkout of each under `state/context/<name>` at the newest commit of that branch, so uncommitted work in a local path is not seen. It refreshes them at start, every 15 minutes, and from the Resources page, where they are also added, edited and removed; a change is checked out at once, without a restart, and entries the page did not touch stay as written. Triage, build and review get the list in their prompts. A `url` is cloned on the host with your git credentials; the page has no credential fields and refuses a URL that carries a user or password. Prefer a local `path`.
- A `child` instead of a path or url names a **sibling child factory**, by the id its parent uses. It is declared here and never inferred from the tree. The factory asks its parent for that sibling's [landed snapshot](isolation.md#sibling-clones), which is the sibling's newest landed commit, not its live clone and not only your pushed branch. The snapshot is mounted when the sibling is on this machine. An unknown or unreachable sibling, or one on another host, is left unmounted with a plain note; the build still runs. On the Resources page, write the source as `child:web`.
- `connectors` is no longer read: tracker issues come in through an [import schedule](schedules.md#import-schedules). An old list is left in the file, unmigrated, and the start log says so.
- `children` (experimental) lists child factories this one can delegate issues to (see [the pipeline](pipeline.md#delegating-to-a-child-factory)): an `id` (lowercase letters, digits, `-`, `_`), the child's `url` (`http` or `https`, no credentials in it), and `token_env`, the name of the environment variable that holds the child's [UI token](#the-ui-token). Ids must be unique, and a child cannot be this factory. A `token` in this file is refused. Children can also be added and removed on the Factories tab; a child listed in this file is removed by editing the file.
- `worker_image` is the image agents run in under Docker isolation, set from Settings or here: one image reference (letters, digits, `.`, `_`, `/`, `:`, `@`, `-`, starting with a letter or digit). It wins over `FACTORY_WORKER_IMAGE` and takes effect at the next start; see [isolation](isolation.md#the-worker-image).
- `ship_env` (a list of environment variable names, default none) names credentials from this factory's own environment that a custom ship flow may use, for a deploy or a push. Only the host's `ship` run receives the values. A name the flow declares with `use` and that is not in the list is granted empty. Agents, every other def, and the `pull_into` fallback receive none of them. Listing an agent credential such as `CURSOR_API_KEY` gives it to that run and removes it from the agent worker, so list a deploy token instead when agents still need the credential. Saving or landing a flow that `use`s one of these names is allowed: the load check grants the name empty, from factory.json and from the names recorded when this file was loaded, so no change to the factory's code is required. The values are redacted from logs, status, Activity, the Ship outcome and issues. A value shorter than 8 characters is removed where it stands as its own token, including after `=`, so it is not left behind for being short and it is not cut out of a longer word. The ship run's journal is under `state/ship-runs`, redacted the same way, and is not part of the run archive. A ship run there that has finished, or has not been written for 90 seconds, is removed after `run_retention_days`. A value that is not a list of names is refused. The names are read again on the next ship; the values are whatever this process was started with. An older `pull_env` is renamed to `ship_env` in one commit when the factory is updated ([migrations](updating.md#migrations)).
- `parent` (optional, experimental) names the factory this one is a child of, so the [Factories tab](factories.md) can show the tree above it: the parent's `url` and `token_env`, with the same rules as a child. It is read for the tree and for the merge policy below, and it is never started or stopped from here.
- **A child's merge policy only tightens its parent's.** With `parent` set, the child reads the parent's policy from `GET /api/status` on the parent's `url`, with the parent's token, and keeps the last policy it read in the ledger. `risk_threshold`, `auto_merge`, `auto_merge_max_lines` and `sensitive_paths` then default to the parent's. A value in this factory's own `factory.json` applies only when it is stricter: a lower threshold or line limit, extra sensitive paths (the lists are joined, and a path the parent lists cannot be dropped), or `auto_merge` `off` rather than `low`. A looser value stays in the file and is ignored; Settings names it and shows `parent` or `own` on each of the four. Other policy keys stay this factory's. If the parent does not answer, that last policy still applies. Until one has been read, nothing merges by itself. A child with no `factory.json` of its own takes the parent's four values. No `parent` leaves this factory unchanged. Compared in [tighten.mjs](../server/factory/tighten.mjs).
- **Child tokens.** A child's token is sent only to that child, as a bearer header from the control plane. It is never returned by the API (the Factories tab shows only whether one is set), never logged, and never written to an issue. `factory.json` lives in the clone, which is mounted into the agent container, so an inline token there would be readable by the agent; name `token_env` instead. That variable is removed from the worker's environment, and so is the parent's `token_env`. A token added on the Factories tab stays in the ledger's `state.json`, which is not mounted into the agent container.

Environment:

| Variable | Meaning |
|---|---|
| `FACTORY_WORKSPACE` | Repository to work on (or `--workspace`). |
| `FACTORY_ISOLATION` | `host` or `docker` (or `--isolation`). |
| `CLAUDE_CODE_OAUTH_TOKEN` | Claude credential, handed to the agent worker. Required under Docker isolation; a stored `claude` login works only with `--isolation host`. See the note below the table. |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` | Agent credentials, honoured when set. Handed to the agent worker like the other agent credentials; see the note below the table. |
| `FACTORY_PORT`, `FACTORY_HOST` | UI address. Default `127.0.0.1:7433`. `FACTORY_PORT` can also be set with `--port`. |
| `FACTORY_TOKEN` | UI and API token; wins over the stored one. `off` runs without a token, on loopback only. See [the UI token](#the-ui-token). |
| `FACTORY_PUBLIC_HOSTS` | Extra `Host` values to accept, comma separated (for a reverse proxy name). |
| `FACTORY_STATE` | The ledger, the clone, scratch space, the [UI token](#the-ui-token), the run archive, and the last good workflows (`workflows.json`, `last-good/`; see [the pipeline](pipeline.md#when-the-workflows-do-not-load)). Default `<workspace>/.jaiph/factory/state`. |
| `FACTORY_RUNS` | Runs directory. Default `<workspace>/.jaiph/runs`. |
| `FACTORY_WORKER_IMAGE`, `JAIPH_RUNTIME`, `FACTORY_WORKER_MEMORY` | Docker mode: the worker image when `worker_image` is not set, the base image the default image is built from (set, it also skips the [released image](releases.md#the-worker-image-of-a-release)), and a memory limit. |
| `FACTORY_SUPERVISED` | `1` when something starts the factory again after it exits with status 75. The launcher sets it for the process it runs; set it yourself under a supervisor of your own. |
| `FACTORY_UPDATE_DEADLINE` | Seconds a release update has to answer `GET /healthz` before the launcher rolls it back. A whole number from 1 to 99999. Default 120. See [Rollback](updating.md#rollback). |
| `FACTORY_JAIPH` | Jaiph command. Default `jaiph`. |
| `FACTORY_CONFIG` | Path of a `factory.json` to read in place of the repository's own. Settings and Schedules cannot write to it. |
| `FACTORY_PROJECT` | Project name. Default: the basename of the workspace; wins over `project` in `factory.json`. |
| `FACTORY_TICK_MS` | Scheduler tick in milliseconds. Default `5000`. |
| `FACTORY_MAX_CONCURRENT` | Agent runs at once, in place of `policy.max_agents`, for older setups. Unset by default. Settings shows when it overrides the saved value. |
| `FACTORY_USAGE_CMD` | Command that prints usage, in place of `claude -p "/usage"`. It runs on the host with the stored `claude` login, because a `claude setup-token` token cannot see the plan's usage. Without a stored login, set this or turn the capacity check off. |
| `CURSOR_API_KEY` | Cursor credential, for the Cursor agents in `agents.jh`. Handed to the agent worker; required under Docker isolation, where a stored login is not visible. See the note below the table. |
| `FACTORY_CURSOR_CMD` | Command whose exit status says whether Cursor can log in, in place of `cursor-agent models`. Used only when `CURSOR_API_KEY` is not set. |
| `FACTORY_CHAOS_CMD` | Command the `chaos_check` schedule runs in place of `node chaos/run.mjs` ([chaos](chaos.md#as-a-schedule)). |
| `GITHUB_TOKEN`, `FACTORY_GITHUB_API` | GitHub import schedule: token (else a logged-in `gh` is used) and API address. |

**Sizing Docker.** The CPUs and memory of the Docker VM (Docker Desktop, Colima and the like) bound everything the factory runs in Docker mode: every agent, and every check those agents run, share them. Give it at least 8 CPUs and 24 GB for 4 agents (`max_agents`). Agent containers started before the factory labelled them (see [isolation](isolation.md)) are never stopped by the factory: stop them once by hand (`docker ps --filter name=jaiph-factory-`, then `docker stop <name>`).

**Agent credentials.** `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `CURSOR_API_KEY` and `OPENAI_API_KEY` are the agent credentials. Under Docker isolation they are removed from the environment of the host worker that runs scripts, and only the agent worker receives them. Under host isolation one worker runs both scripts and agents, so it holds all four. [Command schedules](schedules.md#where-a-command-runs) get none of them in either mode. See [isolation](isolation.md).

**What the workflows are granted.** A workflow script or prompt sees an environment value only for a key it declares (`use KEY`) and the workers grant. Both workers grant the keys listed under `grants` in [contract.json](../contract.json). A key in the table above takes its value from there; the agent container grants the keys it has no use for, such as `GITHUB_TOKEN`, empty. A workflow change that declares any other key is refused when it lands or is saved, by name ([the check](checking-and-landing.md#where-the-work-lands)). Granting a new key is a change to the factory's code (`grants`, `server/workers/commands.mjs`, `docker/worker-entrypoint.sh`; a test keeps them equal), live only after you ship it and restart. `ship_env` is the exception: those names are granted to the ship run only, and the load check accepts them, without a code change.

**Restarting.** Settings offers Restart when a saved change waits for one (the worker image). A ship does not restart unless the repository's `ship` flow runs a restart. The factory records a restart in Activity, stops as on Ctrl-C, and exits with status 75. Runs in flight are cut off and their stages go back in line on the next start, as after any restart (see [the pipeline](pipeline.md)). `jaiph-factory start` and `demo` run the factory in a child process and start it again on that status, with the same environment, so a credential from the original start is still there. A release update that is not healthy in time is rolled back by that launcher; see [Rollback](updating.md#rollback). Under a supervisor of your own (systemd, a container restart policy), set `FACTORY_SUPERVISED=1` and have it restart on status 75. Without either, the restart is refused and Settings says to restart the factory yourself.

`jaiph-factory restart` and `jaiph-factory stop` ask that launcher to restart or stop. They print `restart requested` or `stop requested` and return at once; they do not wait. When no factory is running they print `no factory is running` and exit 1 (usage errors still exit 2; status 75 is the factory asking to be started again, not the command's own status). The launcher writes `launcher.json` in the state directory — its pid and a private socket path — and removes it on exit. The socket itself is a short path under the temporary directory, because a path inside the state directory can be longer than a Unix socket allows. A stale file (the pid is dead, or the process is not this launcher) is removed and is never used to signal some other process. Each state directory has its own file, so two repositories do not share one. Restart leaves `ship-restart.json` beside the pid file. The new process shows `restarted after ship to <commit>` in Activity and deletes it. A restart with no such file, such as Restart in Settings, shows nothing extra. If the new process fails to start, the launcher prints the error and exits. When `bin/factory` itself changed, the running launcher releases `launcher.json` and the socket before it starts the new copy, so the new one is not told a factory is already running.

**Startup and tick errors.** Errors are explained in one sentence with the raw text behind Details, and one that repeats opens a single issue ([pipeline](pipeline.md#plain-error-messages)). For a missing flow env grant, the sentence names the key: add it to the worker grants, or remove the `use` from the flow.

**A worker that cannot start** does not stop the factory: the UI starts anyway, a worker whose workflows do not load serves the last ones that did (a local worker with none serves the shipped ones, for the host defs only), and otherwise the banner says what waits. A schedule whose def the served workflows lack, or defs that cannot be read, are then logged, not fatal; with every worker healthy, defs that cannot be read stop the start with one sentence, after stopping the workers it started. See [the pipeline](pipeline.md#when-the-workflows-do-not-load).

The UI and API are guarded even on loopback: the `Host` header must match (stops DNS rebinding), cross-origin requests are refused, and writes must be JSON. A non-loopback bind requires a token.

## The UI token

Every API call needs the token (all routes: [HTTP API](api.md)), as a bearer header (`authorization: Bearer <token>`) or the cookie `POST /api/login` sets; the UI asks for it. It is compared in constant time.

- **Stored by init.** `jaiph-factory init` (and `demo`) writes a random token to `token` in the state directory (`FACTORY_STATE`), readable by its owner only (`0600`). It is never in `factory.json`, the repository or the clone the agent container mounts. A second init keeps it; to replace it, delete the file and run init again.
- **The login link.** The first start with a new stored token logs `open http://127.0.0.1:7433/#token=… to sign in`. The token is in the fragment, which the browser never sends to the server or in a `Referer`; the page posts it to `/api/login` and removes it from the address bar. Later starts log only where the file is. Nothing else logs the token, and no API answer, `/api/status` and settings included, contains it.
- **`FACTORY_TOKEN`** set to a value wins over the stored token, and is never logged. An empty value counts as unset.
- **`FACTORY_TOKEN=off`** runs without a token, on loopback only (a non-loopback `FACTORY_HOST` refuses to start). Every start logs a warning, and the UI shows a banner.
- **No token at all** (an install from before init stored one) keeps working, with a warning in the log and a banner with **Set a token**. It stores a token like init's, prints its login link, records it in Activity, and the UI asks you to sign in again with it; `/api/status` says which case applies in `auth_mode` (`env`, `stored`, `off`, `none`).

The bind stays loopback (`127.0.0.1`) unless `FACTORY_HOST` says otherwise. Calls between factories are unchanged: a parent sends a child's UI token from `token_env` or the Factories tab ([decision](factory-auth.md)); for a child set up by init, that is the token in the child's state directory.

## The factory's own code

The workflows run from the clone and change when a patch lands. The factory's own code (`server/`, `web/`, `docker/`, `contract.json`, `bin/`) runs from your checkout and changes only after a ship and a restart. When the factory runs from the checkout it works on, it records the commit it started from, and `code` in `/api/status` lists the clone's commits on those paths that this process does not have (`server/factory/drift.mjs`). Settings shows the commit each half runs under Where agents run ("Running code 3ca1ce3 · workflows fb4b194"); once a ship brings your checkout factory code this process does not run, Ready to ship on the Floor says to restart. Nothing pulls or restarts by itself: [Ship](checking-and-landing.md#where-the-work-lands) does, when you press it or a schedule fires, and a restart happens only if that flow runs one.
