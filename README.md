# Jaiph Factory

A versatile orchestration layer on top of agentic development, focused on orchestration, communication between human and agents, and tracking progress. It runs on its own and stops where a human should decide; it orchestrates agents and does not replace them.

You give it a repository and a Claude login. It then:

- takes issues from the web UI, an HTTP call, a tracker (GitHub), or a file dropped in a folder,
- runs scheduled audits (security, docs parity, dependencies, code health) and files what they find for triage,
- has an agent plan and build each issue, and a second agent review and merge it,
- and waits for you at the gates: approving a risky plan, and approving any patch that is not safe to merge without you.

The product of every build is a **git patch**. Nothing an agent writes reaches the repository directly. All the work is written in [Jaiph](https://jaiph.org) workflows that live in your repository and are yours to change.

This is a private project that drives the open-source `jaiph` command.

## Install

Node 20 or later, git, and `jaiph` 0.16 or later on the PATH. Docker is optional and recommended.

```bash
npm install -g git+ssh://git@github.com/<owner>/jaiph-factory.git   # or: npm link, in a clone
```

## Try it in one minute, with no key

```bash
jaiph-factory demo
# open the login link it prints: http://127.0.0.1:7433/#token=…
```

`demo` creates a scratch repository and swaps the model for a small deterministic program ([demo/fake-agent](demo/fake-agent)), so every stage runs for free. Add an issue, run an audit from **Schedules**, edit a workflow on **Flows**. Put `DEMO_HIGH_RISK`, `DEMO_ASK`, or `DEMO_DECLINE` in an issue's details, or `DEMO_SENSITIVE` or `DEMO_REVIEW_REJECT` in its title, to see the other paths.

## Use it on a repository

```bash
cd /path/to/repo
jaiph-factory init                 # copies the default workflows into .jaiph/factory
git add .jaiph/factory .gitignore && git commit -m "Add Jaiph Factory"
export CLAUDE_CODE_OAUTH_TOKEN=...       # required under Docker isolation; a stored `claude` login works only with --isolation host
jaiph-factory start
```

`init` stores a random UI token in `.jaiph/factory/state/token`, outside what git tracks; the first `start` prints a login link with it ([the UI token](docs/configuration.md#the-ui-token)). Agents run in a Docker container that sees the repository read-only when Docker is running, and on the host otherwise. The factory commits landed work to its own clone; you pull it when you want it.

## Documentation

| Page | What it owns |
|---|---|
| [The pipeline and its gates](docs/pipeline.md) | The stages, the issue states, when a patch merges without you, where the work lands. |
| [Confidence and quality scores](docs/scores.md) | The builder's confidence and the reviewer's quality, their rubrics, and when they hold, rebuild or ask. |
| [The watchdog](docs/watchdog.md) | Stuck runs and issues: the fixes that need no agent, the symptoms that need a diagnosis, `policy.stall_minutes`. |
| [Workflows and skills](docs/workflows.md) | `init`, adapting the workflows to a repository, the convention a workflow set must keep, editing, skills. |
| [The tree of factories](docs/factories.md) | The Factories tab: parent and child factories, their stages, start, stop and open. |
| [Ways in](docs/intake.md) | The UI, the API, the drop folder, audits, submitted patches. |
| [Schedules](docs/schedules.md) | Flows and shell commands on a cron clock, the API that edits them, where a command runs, tracker imports, suggested schedules. |
| [Isolation](docs/isolation.md) | What Docker isolation protects, and what it does not. |
| [Decision: authentication between factories](docs/factory-auth.md) | Signed requests with pinned keys in place of shared tokens between a parent and its children; threat model and the follow-up plan. |
| [Decision: Firecracker](docs/firecracker.md) | Whether to move the agent worker to a microVM, the KVM prerequisite, and the follow-up plan. |
| [The assistant](docs/assistant.md) | The Help page's read-only assistant: what it sees, what it costs, its limits. |
| [Configuration](docs/configuration.md) | `factory.json` and the environment. |
| [The ledger](docs/ledger.md) | The database: Markdown issues and CSV logs. |
| [Diagrams](docs/diagrams.md) | Mermaid diagrams in agent text: the vendored library and its security settings. |
| [Decision: several repositories](docs/multi-repository.md) | Proposed, not built: how one factory could serve several repositories, and the follow-up issues. |
| [Architecture](docs/architecture.md) | The code: packages, layers, contracts, tests. |
| [AGENT.md](AGENT.md) | How coding agents should work in this repository. |

The **Help** page in the UI is a searchable reference: shortcuts, pipeline stages, the version and non-secret config, and an FAQ that explains the gates with the running factory's settings filled in. Beside it, a read-only [assistant](docs/assistant.md) answers questions about the factory's issues and settings with the quick-tier agent; each question is one agent run against the daily budget.

## Develop

```bash
npm test                # unit, end-to-end and architecture tests
jaiph test flows        # prompt-mocked workflow tests
npm run chaos           # several factories, a seeded fault plan, invariants (docs/chaos.md)
npm run vendor          # only to change the vendored Mermaid version (docs/diagrams.md)
```

No dependencies and no build step: Node, plain ES modules, static files.

Not covered by an automated test: Docker isolation (checked by hand with the demo agent) and a full build with a real model.
