# Jaiph Factory

Jaiph Factory is a control plane for agentic development. You give it a repository and a Claude login; it takes issues from the web UI, an HTTP call, a tracker, or a file dropped in a folder, runs scheduled audits, has an agent plan and build each issue and a second agent review it, and waits for you at the gates: approving a risky plan, and approving any patch that is not safe to merge without you. The product of every build is a **git patch**. Nothing an agent writes reaches the repository directly. All the work is written in [Jaiph](https://jaiph.org) workflows that live in your repository and are yours to change.

![The Floor after `jaiph-factory demo`](docs/demo.jpg)

## Requirements

- Node 24 or later (its OpenSSL checks the release's post-quantum signature)
- [Jaiph](https://jaiph.org) 0.16 or later on the PATH (`curl -fsSL https://jaiph.org/install | bash`)
- Docker, for isolation (without it, agents run on this machine with no sandbox). A signed release's worker image is pulled instead of built.
- A Claude login (`CLAUDE_CODE_OAUTH_TOKEN`, or a stored `claude` login with `--isolation host`). Claude is the supported backend in this release. Cursor and Codex are experimental ([Agents, tiers and effort](docs/workflows.md#agents-tiers-and-effort)); Docker Cursor needs `CURSOR_API_KEY` ([configuration](docs/configuration.md)).

## Install

How-to path: install here, try the demo below, then run on a repository. For flag lookup, see the [CLI reference](#cli-reference); for topic pages, the [Documentation](#documentation) index.

```bash
npm install -g @jaiph/factory
```

To work on the factory itself, clone the repository and link that checkout:

```bash
git clone https://github.com/jaiphlang/factory.git
cd factory
npm link
```

That runs a git checkout of `main`, which you update with `git pull`. To run a release instead, check out its tag (`git checkout v0.1.0`) and start with `jaiph-factory start`: the factory then tells you about a newer release and can update itself on your click ([Updating](docs/updating.md#the-release-check)).

## Try it in one minute, with no key

```bash
jaiph-factory demo
# open the login link it prints: http://127.0.0.1:7433/#token=…
```

`demo` creates a scratch repository and swaps the model for a small deterministic program ([demo/fake-agent](demo/fake-agent)), so every stage runs for free. Add an issue, run an audit from **Schedules**, edit a workflow on **Flows**. Put `DEMO_LOW_SAFETY`, `DEMO_ASK`, or `DEMO_DECLINE` in an issue's details, or `DEMO_SENSITIVE` or `DEMO_REVIEW_REJECT` in its title, to see the other paths. Stop the demo with Ctrl-C before you start the factory on a repository; both bind `127.0.0.1:7433` by default.

## Use it on a repository

```bash
cd /path/to/repo
jaiph-factory init                 # copies the default workflows into .jaiph/factory
git add .jaiph/factory .gitignore && git commit -m "Add Jaiph Factory"
export CLAUDE_CODE_OAUTH_TOKEN=...       # required under Docker isolation; a stored `claude` login works only with --isolation host
jaiph-factory start
```

`init` stores a random UI token in the state directory (outside the repository); the first `start` prints a login link with it. Running without a token is an explicit opt-out (`FACTORY_TOKEN=off`). See [the UI token](docs/configuration.md#the-ui-token) and [SECURITY.md](SECURITY.md). `init` guesses the check command from the project (`--check` to set it); without one the factory starts but builds nothing.

Agents run in a Docker container that sees the repository read-only when Docker is running, and on the host otherwise. The factory commits landed work to its own clone; you pull it when you want it.

## CLI reference

Command and flag lookup for `jaiph-factory`. Every shipped top-level command is in this table; you do not need the how-to sections above to find a flag.

| Command | Flags | Meaning |
|---|---|---|
| `init` | `--workspace <repo>` | Repository to adopt (default: the one containing the current directory). |
| | `--check "<command>"` | Command that must pass before a patch is merged; without it `init` guesses from the project. |
| | `--force` | Overwrite files that already exist. |
| `start` | `--workspace <repo>` | Initialised repository to run the factory on. |
| | `--isolation docker\|host` | `docker`: agents run in a container that sees the repository read-only and can only produce patches (default when Docker is running). `host`: agents run as you, with no sandbox. |
| | `--port <n>` | UI port; sets `FACTORY_PORT`. |
| `demo` | `--isolation docker\|host` | As for `start`. |
| | `--port <n>` | UI port; sets `FACTORY_PORT`. |
| `restart` | `--workspace <repo>` | Initialised repository the factory runs on. Asks the running launcher to restart the factory and returns at once; prints `no factory is running` (exit 1) when nothing is running. See [Restarting](docs/running.md#restarting). |
| `stop` | `--workspace <repo>` | Initialised repository the factory runs on. Asks the running launcher to stop and returns at once; prints `no factory is running` (exit 1) when nothing is running. See [Restarting](docs/running.md#restarting). |
| `ledger` | `--workspace <repo>` | Print where the ledger is kept: files, sqlite or postgres. See [Moving a ledger between backends](docs/ledger.md#moving-a-ledger-between-backends). |
| | `move --to files\|sqlite\|postgres` | Copy it there, check the copy, and make it the one the factory opens. Nothing is deleted: the old copy is set aside. Stop the factory first. |
| | `set-aside [--remove <name>]` | List set-aside copies; with `--remove` delete one. |
| any | `-h`, `--help` | Print the usage text. |

## Documentation

Index of topic pages. Each row links to the page that owns that subject.

| Page | What it owns |
|---|---|
| [Set up the factory on a fresh server](docs/server-setup.md) | Tutorial. An Ubuntu server reached only through an SSH tunnel, a private GitLab repository, the factory under systemd, and a Ship that pushes to GitLab and deploys a web app. |
| [The workflow contract](docs/contract.md) | The stage files the factory calls, their inputs and results, and what you can customize. |
| [The pipeline and its gates](docs/pipeline.md) | The stages and the issue states, triage, delegation, submitted patches. |
| [Gates](docs/gates.md) | When a human decides, when a patch lands without you, audits. |
| [Checking and landing](docs/checking-and-landing.md) | The check, the lane, approvals that survive a replay, where the work lands. |
| [Capacity](docs/capacity.md) | What runs at once, agent slots, the capacity gate. |
| [Confidence and quality scores](docs/scores.md) | The builder's confidence and the reviewer's quality, their rubrics, and when they hold, rebuild or ask. |
| [The watchdog](docs/watchdog.md) | Stuck runs and issues: the fixes that need no agent, the symptoms that need a diagnosis, `policy.stall_minutes`. |
| [Workflows and skills](docs/workflows.md) | `init`, adapting the workflows to a repository, the convention a workflow set must keep, editing, skills. |
| [The tree of factories](docs/factories.md) | Experimental. The Factories tab: parent and child factories, their stages, start, stop and open. |
| [Ways in](docs/intake.md) | The UI, the API, the drop folder, audits, submitted patches. |
| [Schedules](docs/schedules.md) | Defs of your workflows on a cron clock, the worker each runs on, the API that edits them, how a flow reaches the API, and the shipped examples: the GitHub and GitLab imports and the audits. |
| [Isolation](docs/isolation.md) | What Docker isolation protects, and what it does not. A remote agent worker over ssh (`worker_host`) is experimental. |
| [Decision: authentication between factories](docs/factory-auth.md) | Experimental. Signed requests with pinned keys in place of shared tokens between a parent and its children. |
| [Decision: sandboxing](docs/sandboxing.md) | Proposed. The worker's API as the only channel between the factory and wherever agents run: Docker, ssh or a sandbox service. |
| [Decision: agent credentials](docs/credentials.md) | Proposed. A list of agent credentials, several Claude accounts as fallbacks and other providers beside them, each in its own agent container; usage read through the worker API, and the Jaiph changes that needs. |
| [Decision: ledger store](docs/ledger-store.md) | Built. The ledger as one interface with more than one place to keep it: files, SQLite or Postgres, and `jaiph-factory ledger move` between them. Issues change only through the store, and its writes are asynchronous. Several factories on one ledger: not now. |
| [The assistant](docs/assistant.md) | The Help page's read-only assistant: what it sees, what it costs, its limits. |
| [HTTP API](docs/api.md) | Every route, how to authenticate, and the status codes. |
| [Accounts, roles and attribution](docs/accounts.md) | Signing in with GitHub, the three roles, who each write is recorded as, the `Approved-by` trailer, and turning accounts on. |
| [API tokens](docs/api-tokens.md) | Per-user and automation tokens with a role and an expiry: made by admins, shown once, stored hashed, revocable. |
| [CI and releases](docs/releases.md) | The checks on every pull request, cutting a release, the worker image a release pins by digest, npm. |
| [Configuration](docs/configuration.md) | `factory.json` and the environment. |
| [Running the factory](docs/running.md) | Appearance in this browser, and restarting: a Ship step, or Restart in Settings. |
| [Updating the factory](docs/updating.md) | Versions, backups, what an update does to the ledger, factory.json and the workflows, the upgrade.json manifest, and how to roll back. |
| [Operating the factory](docs/operations.md) | How to run it under a supervisor, add a child, change the worker image, restart. |
| [Appearance](docs/appearance.md) | Theme and background, kept in this browser. |
| [Visual guide](docs/visual-guide.md) | The colour policy: uchu only, a hue per phase, the red scale, grey tags. |
| [The ledger](docs/ledger.md) | The database: Markdown issues and CSV logs. |
| [Diagrams](docs/diagrams.md) | Mermaid diagrams in agent text: the vendored library and its security settings. |
| [Decision: several repositories](docs/multi-repository.md) | Experimental, not built: how one factory could serve several repositories. |
| [Architecture](docs/architecture.md) | The code: packages, layers, contracts, tests. |
| [SECURITY.md](SECURITY.md) | What the sandbox protects, the token default, how to report a vulnerability. |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Running the tests and the check, the architecture caps, the AGENT.md rules. |
| [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) | How to behave here, and how to report behaviour that breaks it. |
| [NEXT.md](NEXT.md) | The queue of planned work: one standalone task per section, with acceptance criteria. |
| [CHANGELOG.md](CHANGELOG.md) | What changed in each release. |
| [AGENT.md](AGENT.md) | How coding agents should work in this repository. |

The **Help** page in the UI is a searchable reference: shortcuts, pipeline stages, the version and non-secret config, and an FAQ that explains the gates with the running factory's settings filled in. Beside it, a read-only [assistant](docs/assistant.md) answers questions about the factory's issues and settings with the quick-tier agent; each question is one agent run against the daily budget.

Licensed under [Apache 2.0](LICENSE).
