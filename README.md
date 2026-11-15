# Jaiph Factory

A software factory that runs on its own and stops where a human should decide.

You give it a repository and a Claude login. It then:

- takes work from an **inbox** (the web UI, an HTTP call, or a file dropped in a folder),
- runs **scheduled audits** (security, docs parity, dependencies, code health) and files what they find as proposals,
- has an agent **plan** and **build** each task, and a second agent **review and merge** it,
- and waits for you at the gates: accepting a finding, approving a risky plan, and approving any patch that is not safe to merge without you.

The product of every build is a **git patch**. Nothing an agent writes reaches the repository directly.

All the work is written in [Jaiph](https://jaiph.org). `jaiph-factory init` copies the default workflows into the repository's `.jaiph/factory/flows`; from then on the repository owns them, an agent can adapt them to the project, and you can edit them from the UI.

## Install

Jaiph Factory is a private tool that drives the open-source [Jaiph](https://jaiph.org) runtime. It needs Node 20 or later, git, and `jaiph` 0.16 or later on the PATH. Docker is optional and recommended.

```bash
npm install -g git+ssh://git@github.com/<owner>/jaiph-factory.git   # or: npm link, in a clone
```

## Try it in one minute, with no key

```bash
jaiph-factory demo
# open http://127.0.0.1:7433
```

`demo` creates a scratch repository and swaps the model for a small deterministic program ([demo/fake-agent](demo/fake-agent)), so every stage runs for free. Add a task, run an audit from **Schedules**, edit a workflow on **Flows**. Put `DEMO_HIGH_RISK`, `DEMO_ASK`, or `DEMO_DECLINE` in a task's details, or `DEMO_SENSITIVE` or `DEMO_REVIEW_REJECT` in its title, to see the other paths.

## Adopt it in a repository

```bash
cd /path/to/repo
jaiph-factory init                 # copies the default workflows into .jaiph/factory
git add .jaiph/factory .gitignore && git commit -m "Add Jaiph Factory"
export CLAUDE_CODE_OAUTH_TOKEN=...       # or rely on a stored `claude` login
jaiph-factory start
```

`init` runs no agent and commits nothing. It copies the default workflows and the audit skills, guesses the **check command** from the project (override with `--check "<command>"`), writes `.jaiph/factory/factory.json`, and adds the run journal to `.gitignore`. You review what you are adopting and commit it. The factory runs the workflows that are committed on your branch and refuses to start without them.

**The first start proposes one task: adapt the default workflows to this repository.** Accept it and an agent reads your agent instructions, build and test setup, CI, docs layout, and any Jaiph workflows you already have under `.jaiph/`, then adjusts the factory's prompts and scripts to fit, reusing your existing workflows where they already do a step well. It may change only `.jaiph/`, it must keep the factory's convention (below), and its patch comes to you for review like any workflow edit. Dismiss the proposal to keep the defaults.

The factory supports Claude only for now. The token is read from the environment and is never stored or shown in the UI.

### The convention a workflow set must keep

The engine is the product; the workflows are free to change. Any set of workflows in `.jaiph/factory/flows` works as long as:

- `factory.jh` exports every def in [contract.json](contract.json) with the same parameters and result fields;
- agent defs do their work in a scratch clone and leave `changes.patch`; they never write to the workspace;
- only the host defs commit.

The first rule is checked every time a workflow changes. The other two are enforced by the read-only mount in Docker isolation and by the patch rules.

## Isolation

| Mode | Where agents run | What they can write |
|---|---|---|
| `--isolation docker` (default when Docker is running) | In a container, as your uid, read-only root filesystem, no capabilities, `no-new-privileges`. | Only a scratch directory, the run journal, and `/tmp`. The repository is mounted **read-only**. |
| `--isolation host` (default without Docker) | As you, on this machine. | Anything you can. The patch rules below still apply, but there is no sandbox. |

In Docker mode the scripts that commit (`land`, `sync`, `revert`, `save_files`) run on the host in a second worker that has no Claude credential. The container has no way to commit, and the commit scripts have no key.

The launcher builds the worker image `jaiph-factory/worker:latest` the first time, from [docker/Dockerfile](docker/Dockerfile). It is the Jaiph runtime image plus Node. The base is `ghcr.io/jaiphlang/jaiph-runtime:latest`; set `JAIPH_RUNTIME` to pin another one (the Jaiph version in it must match the one on the host), or build your own image with the toolchain your check command needs and set `FACTORY_WORKER_IMAGE`.

What Docker mode does not do:

- **The container has outbound network access.** Agents need the model API, and check commands usually need a package registry. Put an egress proxy in front if you need an allowlist.
- **The Claude credential is visible to the agents.** That is inherent.
- **A prompt-injected agent can still write a bad patch.** The guardrails, the reviewing agent, and your review are the defence; none is a proof.

## How it works

```
                           you
                            │  accept · approve plan · approve patch · undo
                            ▼
┌───────────────── control plane ─────────────────┐       ┌──────────── agent worker ────────────┐
│ inbox + ledger   cron clock   web UI + API      │ HTTP  │ jaiph serve .jaiph/factory/flows     │
│ state machine, gates, guardrails                │──────▶│ triage · build · review_merge        │
│ reads every patch as data                       │       │ edit_flows · audits · claude_usage   │
└───────────────┬─────────────────────────────────┘       │ repository: read-only   output: patch│
                │ HTTP                                    └──────────────────────────────────────┘
                ▼
        ┌──────── host worker ────────┐
        │ sync · land · revert        │   scripts only, no agent, no key
        │ save_files · pull_into      │   the only writer of the factory's clone
        └─────────────────────────────┘
```

**One run per unit of work.** Each stage is one exported def in `.jaiph/factory/flows/factory.jh`, called over [`jaiph serve`](https://jaiph.org/how-to/serve). A def takes strings and returns one JSON object. It knows nothing about task states or schedules, so each one also works by hand with `jaiph run` or as an MCP tool.

| Def | Agent? | What it does |
|---|---|---|
| `triage` | yes, read-only | Decides plan / ask / decline, rates risk, writes the plan. |
| `build` | yes | Implements the plan in a scratch clone, runs the check command with up to three repair attempts, and leaves `changes.patch`. |
| `review_merge` | yes | Replays the patch on the newest commit, resolves conflicts, reruns the check, and a reviewing agent recommends merge, reject, or unsure. One task at a time. |
| `edit_flows` | yes | Changes the factory's own workflows from a written instruction. May read everything, may change only `.jaiph/`. |
| `land` | **no** | Commits the reviewed patch to the factory's clone. Refuses if the clone moved since the review. |
| `sync`, `revert`, `pull_into`, `save_files` | **no** | Take your new commits; undo a landed task; fast-forward your checkout; commit a file edited in the UI. |
| `import_issues`, `report_issue` | **no** | Connectors: list a tracker's issues; comment on one. |
| `security_audit` | yes, read-only | Runs the vendored [security-audit skill](skills/security-audit/SKILL.md) (Cloudflare, MIT) and converts its findings. |
| `docs_parity`, `dependency_audit`, `code_health` | yes, read-only | The other scheduled audits. |
| `claude_usage` | no | Reads `claude -p "/usage"` for the usage gate. |

```
proposed ─accept─▶ queued ─triage─▶ plan_review ─approve─▶ ready ─build─▶ built
                      ▲   └─ask─▶ needs_info ─answer─┘   (low risk skips plan review)

built ─review & merge─▶ review ─approve─▶ approved ─land─▶ done ─undo─▶ reverted
                └─ low risk, agent says merge, guardrails pass ─┘
```

A failed run parks the task in **Needs attention** with the error. You choose retry, send it back to the builder, or reject. The factory never retries on its own, except for a run that stopped on a Claude usage limit: that one goes back in line.

## Where a human decides

| Gate | Default | Can it be turned off? |
|---|---|---|
| Accept an audit finding | every finding | Yes: critical and high can queue automatically. |
| Approve a plan | medium and high risk | Yes: always, risky, or never. You can edit the plan first. |
| Answer a question | when triage asks | No. |
| Approve a patch | every patch that fails a guardrail | You can require it for every patch. You cannot remove the guardrails. |
| Approve a workflow edit | always | No. |
| Decide on a failure | every failure | No. |

### When a patch merges without you

Only when **all** of these hold. The control plane computes them from the patch text; none is an agent's claim except the recommendation, which can only say no.

- automatic merging is on (`policy.auto_merge: "low"`),
- triage rated the task low risk,
- the reviewing agent recommends merge,
- the check command passes on the patch replayed on the newest commit,
- the patch changes at most `policy.auto_merge_max_lines` lines (default 200),
- it touches no sensitive path: CI configuration, Dockerfiles, dependency manifests and lockfiles, `.env` files, anything under `.jaiph/`, or a prefix you list in `policy.sensitive_paths`.

Anything else waits for you, with the reasons shown on the task.

**What you approve is the exact change.** If the clone moves before the patch lands, the patch is replayed. A clean replay keeps your approval; a replay that changes the content comes back to you. A landed task has an **Undo** button that adds a revert commit.

Also: a **Pause** switch, a **daily budget** of agent runs (default 40 per 24 hours), and a dismissed finding stays dismissed (audits dedupe by fingerprint).

### Claude usage gate

Before starting agent work the factory reads your Claude usage. Above the threshold (default 90% of the session or of the week) it holds the line: runs in flight finish, nothing new starts, and it checks again every ten minutes. If usage cannot be read, it holds too; you can turn the gate off on the Floor page.

## Where the work lands

The factory never writes to the checkout you work in. It keeps its own clone under `.jaiph/factory/state/clone` and commits there, on your base branch.

- Get the commits with `git pull <clone path> <branch>`, or the **Pull into my checkout** button (fast-forward only, and only when your checkout is clean and on that branch).
- The clone takes your new commits by itself before each merge. If both sides changed the same lines, merging stops and the Floor page tells you.

Layout inside your repository:

```
.jaiph/factory/flows/         the workflows (versioned)
.jaiph/factory/skills/        skills for the agents (versioned)
.jaiph/factory/skills.json    which steps see which skill (versioned)
.jaiph/factory/mcp.json       MCP servers and their steps; no secrets (versioned)
.jaiph/factory/factory.json   behaviour (versioned)
.jaiph/factory/shipped.json   which shipped version each file came from (versioned)
.jaiph/factory/state/         ledger, clone, scratch (ignores itself)
.jaiph/runs/                  Jaiph's run journal (ignored)
```

## Workflows are yours to edit

The **Flows** page browses the whole `.jaiph` directory. Files open in an editor with Jaiph syntax highlighting and compile errors as you type; each `.jh` file also has a graph of its defs. Runs and the ledger are linked to their own pages instead of shown as files.

- **Agents doing tasks cannot change workflows.** A task patch that touches `.jaiph/` is refused.
- **You can, by hand or with a prompt.** "Edit with a prompt" starts an agent that may read the whole repository and change only `.jaiph/`. Its patch is refused if it touches anything else, and it always needs your approval.
- **An edit goes live only if it is valid:** the files compile, `factory.jh` still has every def in [contract.json](contract.json) with the same parameters, and the flow tests pass. Otherwise the clone is left as it was and the running version stays.

**Upgrading the factory does not change your copies.** When a newer factory ships a changed workflow file, the Flows page says so and lets you load the shipped version into the editor to review and save. Nothing is overwritten for you.

## Configure

Behaviour comes from `.jaiph/factory/factory.json` in the repository (or `FACTORY_CONFIG`). It is read at start.

```json
{
  "base_branch": "main",
  "check": "npm ci && npm test",
  "policy": {
    "plan_approval": "risky",
    "proposals": "manual",
    "auto_merge": "low",
    "auto_merge_max_lines": 200,
    "sensitive_paths": ["deploy/", "migrations/"],
    "usage_gate": true,
    "usage_threshold": 90,
    "max_parallel_builds": 1,
    "max_runs_per_day": 40
  },
  "schedules": [
    { "id": "security", "def": "security_audit", "cron": "0 2 * * *",
      "args": { "profile": "quick", "budget": "12", "scope": "whole repository" } }
  ]
}
```

- `check` is required. It can also be set on the Floor page; that setting is stored in the ledger and overrides the file, as do the gates and each schedule's cron and on/off switch.
- `base_branch` defaults to the branch your checkout is on when the factory first starts.
- `cron` uses five fields in the server's local time zone.

Environment:

| Variable | Meaning |
|---|---|
| `FACTORY_WORKSPACE` | Repository to work on (or `--workspace`). |
| `FACTORY_ISOLATION` | `host` or `docker` (or `--isolation`). |
| `CLAUDE_CODE_OAUTH_TOKEN` | Claude credential. Without it the stored `claude` login is used (host mode only). |
| `FACTORY_PORT`, `FACTORY_HOST` | UI address. Default `127.0.0.1:7433`. |
| `FACTORY_TOKEN` | UI and API token. Required off loopback. |
| `FACTORY_PUBLIC_HOSTS` | Extra `Host` values to accept, comma separated (for a reverse proxy name). |
| `FACTORY_STATE` | Ledger, clone and scratch. Default `<workspace>/.jaiph/factory/state`. |
| `FACTORY_RUNS` | Runs directory. Default `<workspace>/.jaiph/runs`. |
| `FACTORY_WORKER_IMAGE`, `JAIPH_RUNTIME`, `FACTORY_WORKER_MEMORY` | Docker mode: the worker image, the base image to build it from, and a memory limit. |
| `FACTORY_JAIPH` | Jaiph command. Default `jaiph`. |
| `FACTORY_USAGE_CMD` | Command that prints usage, in place of `claude -p "/usage"`. |
| `GITHUB_TOKEN`, `FACTORY_GITHUB_API` | GitHub connector: token (else a logged-in `gh` is used) and API address. |

The UI and API are guarded even on loopback: the `Host` header must match (stops DNS rebinding), cross-origin requests are refused, and writes must be JSON. A non-loopback bind requires `FACTORY_TOKEN`.

## Skills and tools for the agents

The **Skills & tools** page is where you give agents more than the workflows. Everything on it is assigned to steps (triage, build, review & merge, workflow edits, audits), and a step gets only what it was assigned. Every change there is a validated commit, like a workflow edit; agents doing tasks cannot make one.

**Skills.** A skill is a folder under `.jaiph/factory/skills` with a `SKILL.md` (a name, a one-line "when to use this", and instructions) plus any supporting files. Write one in the UI, or import a folder from a GitHub repository: it is fetched for you to read first and added only when you confirm. Each step's prompts list the skills assigned to it, and the agent reads one when it applies. The assignment lives in `.jaiph/factory/skills.json`.

**Tools.** A tool is an MCP server, declared in `.jaiph/factory/mcp.json`:

```json
{ "servers": {
    "docs": { "type": "http", "url": "https://mcp.example.com/mcp",
              "headers": { "Authorization": "Bearer ${DOCS_TOKEN}" },
              "stages": ["triage", "build"] }
} }
```

- Each step's agents load exactly the servers assigned to that step (`--strict-mcp-config`), and no others.
- **No secrets in the file.** Write `${NAME}` and set `NAME` in the environment the factory starts with. The control plane fills the values into per-step files under the clone's ignored state directory. A server whose variable is not set is not loaded, and the page says so.
- A `stdio` server (a command) runs next to the agent, so with Docker isolation the command must exist in the worker image. An `http` server needs nothing installed.
- **A tool that can write somewhere acts outside the gates.** The factory reviews patches; it cannot review what an agent does through a tool. Prefer read-only servers, and give the review step none unless it needs one.
- The credential a tool uses is readable by the agents of the steps it is assigned to. That is inherent in giving an agent a tool.

## Connectors: issues in, status back

A connector polls a tracker and files matching issues in the inbox. GitHub is built in:

```json
"connectors": [
  { "id": "issues", "type": "github", "project": "owner/repo", "label": "factory",
    "cron": "*/10 * * * *", "trusted_authors": ["you"], "write_back": true }
]
```

- **What is imported:** open issues carrying `label` (default `factory`; `""` imports every open issue). Pull requests are skipped. Each issue is filed once. `project` defaults to the GitHub repository your checkout's `origin` points at.
- **Trust:** an issue is text written by someone else. It arrives as a **proposal** you accept or dismiss, and its patch never merges without you. Issues opened by a login in `trusted_authors` are queued straight away and may auto-merge like your own tasks.
- **Status back:** when the task lands, is rejected, or is reverted, the factory comments on the issue (turn off with `"write_back": false`).
- **Credentials:** `GITHUB_TOKEN` from the environment, or the token of a logged-in `gh`. Connectors run in the host worker; the token never enters the agent container. `FACTORY_GITHUB_API` points at GitHub Enterprise.
- **Schedules page:** shows each connector's last import and an **Import now** button.

A connector is two scripts in `.jaiph/factory/flows/connectors.jh` returning one shape, so GitLab, Linear or Jira are added there without touching the engine.

## Feed the inbox

- **UI:** Inbox, New task.
- **Trackers:** a connector (above).
- **HTTP:** `curl -X POST localhost:7433/api/tasks -H 'content-type: application/json' -H "authorization: Bearer $FACTORY_TOKEN" -d '{"title":"…","body":"…"}'`
- **Files:** drop a `.md` or `.txt` file into the drop folder shown on the Floor page. The first line is the title.
- **Audits:** on their schedule, or **Run now**.

## Look inside

- **Runs** lists every run in the runs directory. It reads Jaiph's journal (`run_summary.jsonl`) from disk: the step tree, each step's output, logs, and artifacts, including every `changes.patch`.
- **Graph** on a run draws the def with `jaiph graph` and outlines the steps that ran, are running, or failed. With a Jaiph build that has no graph depth option, the whole graph is drawn and the depth control is hidden.
- **Help** in the UI explains the gates with this factory's current settings.

## Develop

```bash
npm test                # cron unit tests + end to end (host isolation)
jaiph test flows        # prompt-mocked flow tests
jaiph compile flows
npm run vendor          # optional: fetch a pinned Mermaid so graphs work offline
```

The end-to-end test starts the real control plane and a real `jaiph serve` worker against a scratch repository, with the demo agent in place of a model. It covers the patch pipeline, every gate and guardrail, replay after the base moves (clean and conflicted), undo, the `.jaiph` path rules, workflow editing and validation, the usage gate, sync and pull, audits, `init`, the GitHub connector against a stand-in API, skills and MCP server configuration, and the HTTP guards.

Not covered by an automated test: Docker isolation (checked by hand with the demo agent: full pipeline, workflow edits, and the container's read-only mounts) and a full build with a real model.

Edit the shipped workflows in [flows/](flows/). A repository that already has its copy sees the change as "shipped version changed" on its Flows page.

No dependencies, no build step: Node 20 or later, plain ES modules, one HTML page.
