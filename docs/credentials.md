# Decision: agent credentials and capacity in the container

**Summary.** Status: **proposed** (record written 2026-12-12). The factory takes a list of agent credentials in place of one secret per provider: several Claude accounts as fallbacks, and Cursor, Codex and Anthropic API keys beside them. Each credential gets its own agent container, which holds that credential and nothing else. Each container reports its own usage through the worker API, so the host needs no `claude` login and no `claude` command. The design builds on Jaiph 0.17.0 and adds three general features to Jaiph, which ship in the next Jaiph release. [Capacity](capacity.md) and [isolation](isolation.md#agent-credentials) own what runs today.

## The problem

The factory runs one agent container, and that container holds every agent credential it was started with ([isolation](isolation.md#agent-credentials)). Four environment variables count as credentials (`AGENT_SECRETS` in `server/workers/commands.mjs`), one value each. These limits follow from that:

- **One account per provider.** A second Claude account can't be added, so work stops when the one account reaches its session or weekly limit.
- **Capacity needs a login on the host.** The `capacity` def runs on the host worker and reads `claude -p "/usage"` with the stored `claude` login there ([capacity gate](capacity.md#capacity-gate)). The agents use `CLAUDE_CODE_OAUTH_TOKEN` in the container, and a token from `claude setup-token` can't read plan usage. So an installation keeps two Claude credentials for one account, one of them on the host.
- **Readings are per provider.** Readings, the `out_of_quota` marks, spend and the quota hold are all keyed by backend name (`server/factory/usage.mjs`, `choose` in `flows/lib/agents.jh`), so two accounts of one provider can't be told apart.
- **Every agent sees every secret.** A build that only needs Claude runs in a container that also holds the Cursor and OpenAI keys.
- **A usage limit costs hours.** Jaiph retries a failed prompt with the same backend and the same credential, waiting from 15 seconds to 2 hours. A run that hits an account's limit keeps its slot for that whole time, and the factory notices only from the error text.

Jaiph 0.17.0 has no part of this. `jaiph serve` reads its environment once, at start, and every run it serves uses that environment. Jaiph reads no usage, records no tokens or cost, and has no failover between accounts. Jaiph rejected a credential proxy in its ADR 0001, and this design does not bring one back.

## The decision

The decision has five parts:

| Part | Does | Where |
|---|---|---|
| **Credential list** | Names each credential, its backend, where its secret is, and its place in the fallback order. Holds no secret | `factory.json` |
| **One worker per credential** | The connector starts an agent container per credential, with only that credential in it, when work first needs it, and stops it when idle | Factory |
| **Usage from the worker** | `GET /usage` on the worker's own API reads the credential the worker was started with | Jaiph |
| **Choice in the workflows** | `agents.jh` picks a credential for each tier from the readings, as it picks a backend today | Workflows |
| **Routing** | The control plane sends each agent run to the container of the credential the workflows picked, and moves work on when a credential reports a limit | Factory, with Jaiph's limit failure |

### The credential list

`credentials` in `factory.json` is a list. Its order is the fallback order within a backend:

```json
"credentials": [
  { "id": "claude-main", "backend": "claude", "login": true },
  { "id": "claude-team", "backend": "claude", "token_env": "CLAUDE_TEAM_TOKEN" },
  { "id": "cursor", "backend": "cursor", "token_env": "CURSOR_API_KEY" },
  { "id": "openai", "backend": "codex", "token_env": "OPENAI_API_KEY" }
]
```

| Key | Meaning |
|---|---|
| `id` | Lowercase letters, digits and `-`, unique. Shown in the UI, the readings, Activity and the run's record. Never a secret |
| `backend` | `claude`, `cursor` or `codex`, the backends Jaiph supports |
| `token_env` | The name of the factory's environment variable that holds the secret, as `children[].token_env` does. The container gets it under the backend's own name: `CLAUDE_CODE_OAUTH_TOKEN` (or `ANTHROPIC_API_KEY` with `"kind": "api_key"`), `CURSOR_API_KEY` or `OPENAI_API_KEY` |
| `login` | `true` for a stored Claude login, kept under `state/credentials/<id>/` with mode `0600`. Only for `claude` |

A credential has either `token_env` or `login`. Without a `credentials` key, the factory builds the list from the variables it reads today, one entry each, so an existing installation changes nothing.

`jaiph-factory credentials login <id>` makes a stored login. It runs `claude /login` in a one-off worker container with `CLAUDE_CONFIG_DIR` on `state/credentials/<id>/`, and the person opens the printed address in their browser. No `claude` command is needed on the host.

### One worker per credential

The connector keeps one agent container per credential, started the first time a run or a reading needs it ([sandboxing](sandboxing.md)). Each container gets only its own credential: `-e` at `docker run`, or ssh stdin for a remote worker. For a stored login, the connector puts a copy of the login folder in, writable, and sets `CLAUDE_CONFIG_DIR` to it. A container with no run for 15 minutes is stopped, and its login folder is copied back first (see [open questions](#open-questions)).

`policy.max_agents` stays one limit shared by every container. The factory counts slots across all of them, as it does now across old and new containers after a workflow change.

Several credential sets in one `jaiph serve` process were considered and rejected. The agents in a container run as the same user as `jaiph serve`, so any agent could read every secret that process holds. One container per credential is what keeps each agent to one secret.

### Changes in Jaiph

Each change is a general `jaiph serve` and runtime feature, useful outside the factory, with nothing named after the factory:

| Change | What it does | What the factory gets |
|---|---|---|
| **`GET /usage`** on `jaiph serve`, and `jaiph usage --json` on the command line | Reads the usage of the credential the process runs with, per backend: `{backend, logged_in, quota: {session, week}, resets_at, error}`. Claude with a stored login reads `/usage`; a token, Cursor and Codex report whether they can authenticate, with no quota. Authenticated with the serve token, never returns a secret | Readings come from each worker. No new def, no new grants, and the `claude /usage` text is parsed in one place |
| **A limit is its own failure** | A backend that reports a usage limit (Claude's "usage limit reached", HTTP 429 with a quota error from Codex, Cursor's equivalent) ends the prompt with status `limit` and `resets_at`, and Jaiph does not retry it | The run fails in seconds, and the factory knows why without reading error text |
| **Tokens and cost on `PROMPT_END`** | The journal records input and output tokens, and cost when the backend reports it (Claude's `result` event, Codex's `usage` field) | Spend per credential in tokens and money, not only minutes |

`GET /usage` replaces most of `flows/lib/usage.jh` and the host's `capacity` def. The decision stays in the workflows. The factory collects the readings and calls a host def, `capacity_of(readings)`, which runs `agents.has_capacity` on them and needs no secret.

### Choice in the workflows

The roster in `agents.jh` stays `backend:model` per tier. `choose` expands each backend into its credentials in list order, so `deep: claude:opus | cursor:grok-4.7` tries `claude-main`, then `claude-team`, then `cursor`. Readings are keyed by credential id and carry `backend`. The limits stay per backend, and a credential may set its own in `agents.jh` as `<tier or *> <credential id> <window> <percent>` lines.

`has_capacity` returns the credential with each choice, as `<credential id>=<backend>:<model>`, for each tier and for the cross review of each tier:

```json
{ "ok": true, "tiers": { "deep": "claude-main=claude:opus", "quick": "claude-team=claude:sonnet" },
  "cross": { "deep": "claude-team=claude:sonnet", "quick": "cursor=cursor:grok-4.6" } }
```

`agents.jh` stays the only file that knows models, backends and limits.

### Routing

The control plane already keeps the last `tiers` from the capacity check. It sends each agent stage to the container of the credential named for that stage's tier, or under `cross` for the agent review. The stage gets `readings` with only that credential in them, so the stage's own `pick` picks that backend and model with no change to the stage files.

A run whose prompt ends with status `limit` marks that credential `out_of_quota` until its `resets_at`. The factory puts the issue back in line, and the next capacity check moves the tier to the next credential. Readings are taken on the cadence used now (5 minutes while open, 10 while holding), from running containers only. A credential whose container is not running is read when it is first needed, so an unused fallback costs nothing.

## What changes for the person running the factory

- A second Claude account is one entry in `credentials` and one `credentials login`, with no restart of the running work.
- The host needs neither `claude` nor a stored login. The setup tutorial loses the Claude install and its login step.
- Settings shows one row per credential: its id, backend, whether it is logged in, its quota, its tokens and cost this week, and whether it is the one in use for each tier. It never shows a secret or the name of the variable that holds it.
- Each agent sees one credential. A stored login is a stronger secret than a `setup-token` token, because it can refresh itself and reads the account's usage, and the agent that uses it can read it. A token stays the choice for an account that needs no quota figures.

## What it costs

- **Memory.** Each running container takes its own memory, and two Claude accounts plus Cursor may mean three containers. Idle stop keeps an unused fallback at none.
- **Seeding.** Each container is seeded with the clone and the factory's files, as a fresh container is today after a workflow change.
- **Contract.** One replaced def under the two-step rule ([the convention](workflows.md#the-convention-a-workflow-set-must-keep)): `capacity_of(readings)` goes in as an optional def, `capacity` moves to optional and stays exported for one release, and a later release removes it. `FACTORY_USAGE_CMD` and `FACTORY_CURSOR_CMD` leave the grants in that later release.
- **A Jaiph release.** The factory needs the release with the three Jaiph changes on the host and in the worker image, tag and digest together.

## Order of work

Each step lands on its own with its tests passing, and the factory keeps working throughout. Steps 1 to 3 are in Jaiph. The Jaiph steps are tasks in the Jaiph repository's QUEUE.md, and the factory steps are tasks in [NEXT.md](../NEXT.md).

1. **Jaiph: a limit is its own failure.** Status `limit` with `resets_at`, no retry, for each backend.
2. **Jaiph: `GET /usage` and `jaiph usage --json`.** Move the parsing of `claude /usage` from `flows/lib/usage.jh` into Jaiph, with its tests.
3. **Jaiph: tokens and cost on `PROMPT_END`.** Then release.
4. **Factory: move to that release.** 0.17.0 already fails a def call that leaves out an argument, so check that every dispatch passes every parameter, `""` included. A `string` argument is now taken as raw text.
5. **Prove the stored login in a container** (the [open questions](#open-questions)), before anything depends on it.
6. **The credential list.** Read and check `credentials`, build the default from today's variables, and show the list in Settings. Nothing routes by it yet.
7. **One worker per credential.** The connector keys its containers by credential id, with only that credential in each, idle stop, and the login folder copied in and back. With the default list there is still one container.
8. **Readings per credential.** Readings from `GET /usage` on each worker, `capacity_of` on the host, readings and `out_of_quota` keyed by credential id, and `choose` expanding backends into credentials.
9. **Routing.** Stages go to the chosen credential's container, `cross` for reviews, and a `limit` moves the work to the next credential.
10. **Docs and setup.** Update [capacity](capacity.md), [isolation](isolation.md), [configuration](configuration.md) and [the setup tutorial](server-setup.md), which loses its Claude login step.

## Open questions

- **Does a login refresh itself in a copy?** Claude Code refreshes a stored login's access token and writes the new one to `.credentials.json`. If the refresh also replaces the refresh token, a copy that is not written back is logged out at the container's next start. Step 5 finds out, and copying the folder back after each run and at idle stop is the plan until then.
- **Can two prompts share one login folder?** With `max_agents` above 1, a container runs prompts side by side on one `CLAUDE_CONFIG_DIR`. Step 5 checks whether two refreshes at once break the login. If they do, Jaiph could serialise refreshes for one config folder, or a stored login gets one prompt at a time and tokens carry the parallel work.
- **Does Cursor report usage anywhere?** If `cursor-agent` has a usage command or header, `GET /usage` reads it in step 2; otherwise Cursor stays limited only by `limit` failures.
- **The remote worker.** `worker_host` sends secrets over ssh stdin today. A login folder needs a file put over ssh, which the ssh connector does not have yet ([sandboxing](sandboxing.md)).
