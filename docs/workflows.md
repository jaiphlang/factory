# Workflows and skills

**Summary.** The factory's workflows are Jaiph files in the repository's `.jaiph/factory/flows`, or the directory factory.json's `flows` names. `init` copies the defaults, an agent can adapt them to the project, and you edit them from the UI. Any set of workflows works if it keeps the convention described here. Skills are instructions assigned to steps.

## Adopting the factory

```bash
cd /path/to/repo
jaiph-factory init                 # copies the default workflows into .jaiph/factory
git add .jaiph/factory .gitignore && git commit -m "Add Jaiph Factory"
export CLAUDE_CODE_OAUTH_TOKEN=...       # required under Docker isolation; a stored `claude` login works only with --isolation host
jaiph-factory start
```

`init` runs no agent and commits nothing. It copies the default workflows and the audit skills, guesses the **check command** from the project (override with `--check "<command>"`), writes `.jaiph/factory/factory.json`, and adds the run journal to `.gitignore`. You review what you are adopting and commit it. The factory runs the workflows that are committed on your branch and refuses to start without them.

**The first start files one workflow edit: adapt the default workflows to this repository.** An agent reads your agent instructions, build and test setup, CI, docs layout, and any Jaiph workflows you already have under `.jaiph/`, then adjusts the factory's prompts and scripts to fit, reusing your existing workflows where they already do a step well. It may change only `.jaiph/`, it must keep the factory's convention (below), and its patch comes to you for review like any workflow edit. Reject it to keep the defaults.

Claude is the supported backend in this release. Cursor and Codex in the roster are experimental (see [Agents, tiers and effort](#agents-tiers-and-effort)); Cursor needs `CURSOR_API_KEY`, described in [configuration](configuration.md). The token is read from the environment and is never stored or shown in the UI.

## The convention a workflow set must keep

The engine is the product; the workflows are free to change. Any set of workflows in `.jaiph/factory/flows` works as long as:

- `factory.jh` exports every def in [contract.json](../contract.json) with the same parameters and result fields (an `optional` def (`ask`, `doctor`) may be left out, but if it is there it keeps its parameters; the [score fields](scores.md) in `optional_results` may be left out too);
- each issue stage returns JSON whose first field is `status`, one of the statuses in [the contract](contract.md#the-issue-stages) (the factory branches on it alone, and a result without a valid status is a failed run in **Needs attention**);
- agent defs do their work in a scratch clone and leave `changes.patch`; they never write to the workspace;
- only the host defs commit.

The shipped stages get the status and the other agent fields from Jaiph's typed `prompt … returns "{…}"`, with enums for status-like fields and arrays of records for lists, so Jaiph checks the answer's shape. An answer that does not match fails the step without a retry, and the issue goes to **Needs attention** with the field Jaiph named; the builder alone is first asked once to restate its answer, so a build's work is not lost to one wrong field. A `*.test.jh` that mocks such a prompt must return JSON that matches its schema.

Everything else in `factory.jh` is customization: the defs your schedules name (the GitHub import, the audits) are examples the factory knows nothing about. A schedule in `factory.json` names the def and the worker it runs on, and a flow that files issues or reports outcomes calls the [HTTP API](api.md#issues) ([schedules](schedules.md)). Add, change or delete them without touching the factory.

The first rule is checked every time a workflow changes, and already in Integrate for a patch that changes the workflows ([the pipeline](capacity.md#what-runs-at-once)). The other two are enforced by the read-only mount in Docker isolation and by the patch rules.

**Retiring a def.** When the control plane stops calling a def, remove it from contract.json. The factory that lands the change still runs the older contract and checks the new workflows against it, so keep `factory.jh` exporting the def with the same parameters until the factories that call it run the new contract; its body may fail with one sentence. Defs the control plane still calls but that are not part of the contract (`validate_landed`) are exported from `factory.jh` marked "internal, not contract".

**Replacing a def.** In one release, add the new name under `optional` and move the old name there too, still exported with the same parameters. The control plane calls the new def when the workflows serve it, and the old def otherwise. Remove the old def only in a later release, never in the one that adds the new name ([the two-step rule](updating.md#migrations)): the factory landing the change still checks workflows against the contract that requires the old name. The stage defs (`review`, `integrate`, `rewire`, `undo`) replaced the older review, check and edit defs and `revert` in one step, landed with the factory paused ([the workflow contract](contract.md)).

A workflow script or prompt sees an environment value only for a key it declares (`use KEY`) and the workers grant. Both workers grant the keys listed under `grants` in [contract.json](../contract.json). A key in [the environment table](configuration.md) takes its value from there; the agent container grants the keys it has no use for, such as `FACTORY_API`, empty. The workers grant their own keys, and any other key the workflows declare is granted empty, so workflows newer than the factory's code still start; the flow sees an empty value until the factory's code grants the key properly. That covers workflows that arrive with your commits; a workflow change landed or saved through the factory is refused instead when it declares a key the workers do not grant, other than a name listed in `ship_env` or in a schedule's `env` ([the load check](checking-and-landing.md#where-the-work-lands)). Granting a new key is a change to the factory's code (`grants`, `server/workers/commands.mjs`, `docker/worker-entrypoint.sh`; a test keeps them equal), live only after you ship it and restart. `ship_env` and a host schedule's `env` are the exception: those names are granted to the ship run, or to that schedule's runs, only, and the load check accepts them, without a code change ([per-schedule environment](schedules.md#per-schedule-environment)).

## Shipping

**Ship** on the Floor, and a Ship schedule, call the `ship` stage on the host worker with the commit to ship (the clone's head), your checkout and its branch ([where the work lands](checking-and-landing.md#where-the-work-lands)). `ship` is required, and Ship means deploy: the shipped `flows/ship.jh` pulls the commit into your checkout. It refuses when the checkout is on another branch, has uncommitted changes (it says in how many files), or has commits the clone lacks, and it never merges or forces. Replace or extend its `main` with your own steps. It returns `{status: shipped | refused | failed, commit, steps, reason}`: `refused` when nothing changed, `failed` when a step failed, and `steps` one line per step, which stay as hover text on the summary line. Ready to ship puts one muted line under the heading (how many commits wait, then last shipped or why a ship stopped) and **Ship** at the top right of that heading. The first line of the comment above `ship` in `factory.jh` is the description the API already returns. A step that needs a credential declares it with `use`; the factory grants the value from its own environment only when `ship_env` lists the name, and only for this run. Saving or landing that flow is allowed ([Configuration](configuration.md)).

This factory's own repository restarts after a ship. [docs/examples/ship.jh](examples/ship.jh) is that step and the `main` that runs it after the pull, and init does not install it. Add its script to `ship.jh` (an installation's copy is `.jaiph/factory/flows/ship.jh`) and replace `main` with its `main`; do not copy it over the whole file, which keeps the pull it reuses. Set the first line of the comment above `ship` in `factory.jh` to "Pulls and restarts the factory." The engine does not restart anything; the step runs `jaiph-factory restart`. Activity then shows `restarted after ship to <commit>` ([Restarting](running.md#restarting)).

## Agents, tiers and effort

`lib/agents.jh` is the one file that knows models, backends and limits. Its `roster` lists, for each tier of work, the agents in order of preference as `backend:model`, and `|` means OR: the first agent that is logged in, not out of quota and within every limit takes the work. The limits are named constants: `claude_session_max_percent` (90) and `claude_week_max_percent` (95) for every tier, `deep_claude_week_max_percent` (85) for deep work, which stops earlier in the week, and the same three for Cursor, which apply once a Cursor reading reports usage. `deep_from_risk` (7) and the time budgets `budget_<stage>_minutes` are in the same file (see [Usage and budgets](contract.md#conventions)).

```
deep: claude:opus | cursor:grok-4.7
quick: claude:sonnet | cursor:grok-4.6
```

- **The tier follows the risk.** Build runs on the deep tier when the issue's risk is at least `deep_from_risk`, and on quick below it; the factory reads the constant from the clone's `agents.jh` and passes `tier`. A workflow edit is always risk 10, so rewire runs deep. Triage, the audits, the Help assistant, Dr. Watson and the agent test run on quick. Triage still picks a tier and an effort (`low`, `medium` or `high`) for each task; the issue page shows both, and the effort is passed to build.
- **Review is a cross review.** It runs on the other tier from the build (a deep build gets a quick review and the other way round), or on another provider of the build's tier when the other tier has no room (`agents.cross_pick`).
- **Each stage file picks its own agent.** `factory.jh` passes the contract parameters, `readings` included, to the stage's `main`, which asks `agents.pick` (or `cross_pick`) and runs through a small `*_on` helper that sets `agent.backend` and `agent.model` in its own config block. Jaiph applies a backend or agent flags from an imported file only when `JAIPH_AGENT_BACKEND_IMPORT_UNLOCK`, `JAIPH_AGENT_CLAUDE_FLAGS_IMPORT_UNLOCK` and `JAIPH_AGENT_CURSOR_FLAGS_IMPORT_UNLOCK` are `1`; both workers set them. With empty `readings`, as when you run a def by hand or the capacity check is off, each tier uses its first agent. When no agent of the tier has room, the stage fails with `waiting for capacity: <the rule that failed>`, and the factory puts the issue back in line and reads capacity again.
- **Effort and the time budget** have no Jaiph option, so both are stated in the agent's prompt.

To add an agent, change the order, move a limit or a budget, edit `lib/agents.jh`; nothing in the control plane changes. A backend must be one Jaiph supports (`claude`, `cursor`, `codex`) and one `lib/usage.jh` can read: Claude's usage, or whether Cursor can log in.

## Editing workflows

The **Flows** page browses the whole `.jaiph` directory. Files open in an editor with Jaiph syntax highlighting and compile errors as you type; each `.jh` file also has a graph of its defs. Runs and the ledger are linked to their own pages instead of shown as files.

- **Agents doing issues cannot change workflows under `.jaiph/`.** An issue patch that touches `.jaiph/`, in any letter case (`.JAIPH/`, `.Jaiph/`), is refused.
- **Workflows kept elsewhere** (`"flows": "flows"` in factory.json; this engine serves its own `flows/` that way) can change in an ordinary issue, together with the code that needs it. Such a patch never lands without you, and landing it checks the workflows like an edit below, rolling back when they break.
- **You can, by hand or with a prompt.** "Edit with a prompt" starts an agent that may read the whole repository and change only `.jaiph/`. Its patch is refused if it touches anything else, and it always needs your approval.
- **An edit goes live only if it is valid:** the files compile, `factory.jh` still has every def in [contract.json](../contract.json) with the same parameters, the flow tests pass, and `jaiph serve` loads them with the keys the workers grant ([the load check](checking-and-landing.md#where-the-work-lands)). Otherwise the clone is left as it was and the running version stays.

**Upgrading the factory does not change your copies.** When a newer factory ships a changed workflow file, it opens one workflow-upgrade issue with the diff, once for that release, and the Flows page says so. If the diff cannot be built, the issue says why instead ([migrations](updating.md#migrations)). You review the issue like any workflow edit, or open a shipped version from **Compare** to load it as a draft and save. Nothing is overwritten for you. **Keep mine** records the shipped versions as seen and leaves your copies as they are; the notice comes back only when a shipped file changes again.

## UI text

**The build and review prompts carry one set of UI text rules.** `ui_text_rules` in `flows/lib/prompts.jh` holds them, and [AGENT.md](../AGENT.md#ui-text) repeats them word for word. The builder reads the whole panel or view its patch touches and ends its answer with each changed panel's final text. When the patch changes a file under `web/`, the reviewing agent (`review`) checks each changed view against the rules and quotes the visible text of each changed panel in its notes. A contradiction or an internal term in that text is a blocking finding, so it recommends reject. A patch without `web/` changes gets no UI text check. In the demo, a title with `DEMO_UI_PANEL` builds a panel under `web/`, and `DEMO_UI_INTERNAL` adds a line the check blocks.

## Skills

A skill is a folder under `.jaiph/factory/skills` with a `SKILL.md` (a name, a one-line "when to use this", and instructions) plus any supporting files. On the **Skills** page you write one, or import a folder from a GitHub repository: it is fetched for you to read first and added only when you confirm. The repository is an `owner/repo` under the rules of [the GitHub import](schedules.md#the-github-import-and-write-back), and a path holding `.` or `..` is refused, so a token only reaches that repository's paths. Owner and repo match in any case, and a renamed repository is followed to the name GitHub's record of it gives; a file address or redirect to another owner or repository is refused before the token is sent.

Each skill is assigned to steps (triage, build, review and check, workflow edits, audits) in `.jaiph/factory/skills.json`. A step's prompts list the skills assigned to it, and the agent reads one when it applies. Every change on that page is a validated commit, like a workflow edit; agents working on issues cannot make one.

`init` copies five skills. **docs-parity**, **diataxis** and **security-audit** come assigned to the audits. **diataxis** is the structure check of the docs parity audit: it classifies pages as tutorial, how-to, reference or explanation, and reports pages that mix types or readers' missing ones, below the code-versus-docs findings. **parent-factory** tells an agent how to read the issues, progress and runs of the child factories, and to treat them as data (see [reading the factories below](factories.md#reading-the-factories-below)). It comes assigned to triage; assign it to build too when builders need the children's data. **ui-density** sets caps on what a web-app screen shows by default: groups, buttons, prose, errors, help. It comes unassigned. In a repository with a UI, assign it to build and review & merge, and add a line `UI audience: expert` or `UI audience: general` to the repository's AGENT.md, so agents know which caps apply.
