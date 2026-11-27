# The factory recipe

`factory.jh` is the registry: it exports one def per stage of the contract, named as in `contract.json`, and each one passes its parameters, `readings` included, to `main` in that stage's file. A def's name and parameters stay in `factory.jh`; what a stage does lives in its file. [The workflow contract](../docs/contract.md) is the convention a workflow set keeps. This page is the map of the files.

Four places are yours to change. The rest is the factory's own recipe.

- [`lib/tests.jh`](lib/tests.jh) runs the project's check command. Build and a sync resolution get it passed in; Integrate reads it from factory.json (`check_command`).
- [`lib/agents.jh`](lib/agents.jh) chooses which agent takes which work, within which limits, and how many minutes each stage may take.
- [`ship.jh`](ship.jh) is what Ship does after the pull.
- [`schedules/`](schedules) holds the scheduled jobs.

Each stage file chooses its agent in `lib/agents.jh` and sets `agent.backend` and `agent.model` in the config block of a small `*_on` helper. Jaiph applies a backend or agent flags from an imported file only with `JAIPH_AGENT_BACKEND_IMPORT_UNLOCK`, `JAIPH_AGENT_CLAUDE_FLAGS_IMPORT_UNLOCK` and `JAIPH_AGENT_CURSOR_FLAGS_IMPORT_UNLOCK` set to `1`, which both workers do. `integrate` and `resolve_sync` still choose in `factory.jh`.

## Stages

One file per stage, at the top of `flows/`, each with `export def main`. In pipeline order. Inputs are the stage's parameters; agent stages also take `readings` and pick their agent from it; the output is the JSON the stage returns, with `status` first ([the workflow contract](../docs/contract.md)). The factory branches on `status` alone. Agent steps answer through Jaiph's typed `prompt … returns "{…}"`: status-like fields are string enums and lists are arrays of records, so Jaiph checks the shape and an answer that does not match fails the run, naming the field. Scripts add the deterministic fields (patch stats, `base_sha`, `check`).

**Triage** — [`triage.jh`](triage.jh) — agent on the quick tier, read-only. Inputs: issue id, title, body, earlier context. Output: status (`planned`, `split`, `needs_info`, `declined`), reason, question, form, tasks (each: title, kind, risk, tier, effort, priority, summary, plan, existing, after, child). The flow sets `planned` for one new task and `split` for several or one folded into an existing issue.

**Build** — [`build.jh`](build.jh) — agent. Inputs: id, title, plan, feedback, the check command, a prior patch, tier (by risk), effort. Output: status (`built`, `needs_info`, `failed`), reason, question; with `built` also the patch stats, `base_sha`, the check result, the builder's confidence (`confidence_score`, `confidence_reason`, `confidence_note`, `assumptions`) and `key_changes`. A repair after a failed check answers its scores and `key_changes` again, and they replace the build's. The patch is `changes.patch`.

**Rewire** — [`rewire.jh`](rewire.jh) — agent. Build for the factory's own workflows: changes only the workflows, from a written instruction. Output: as build.

**Review** — [`review.jh`](review.jh) — agent on the other tier from the build. Inputs: id, title, plan, the builder's patch, the commit it was built on, the builder's tests outcome, the build's tier, effort, readings. Output: status (`approve`, `reject`, `unsure`), reason, summary, notes, `quality_score`, `quality_note`, `confidence_agreement`, `key_changes` (`[]` keeps the builder's). Runs right after the build.

**Integrate** — [`integrate.jh`](integrate.jh) — the merge queue; an agent only when a replay conflicts. Inputs: issue ids, patch files and plan files (one line each, in landing order), the commit to integrate onto, model, effort. Replays the patches, resolves a conflict (`recover`), runs [`lib/tests.jh`](lib/tests.jh) once on the combined tree (the check command from factory.json, or the flow tests when only the workflows change) and the contract check, bisects a failing batch. Output: status (`landed`, `failed`, `unresolved`), commits, base, failed id, output, changed; the landed commits are the artifact `landed.bundle`.


**Ship** — [`ship.jh`](ship.jh) — **[host]**. Inputs: your checkout and branch. Output: `{head, refused, steps}`. The default only fast-forwards. A refused pull stops the flow before `after_pull`. The first line of the comment above `ship` in `factory.jh` is the button's subtitle.

**Sync** — [`sync.jh`](sync.jh) — **[host]**. Inputs: your checkout and branch. Output: `status|head|upstream`.

**Undo** — [`undo.jh`](undo.jh) — **[host]**. Input: the commit to undo. Output: `{commit}`.

## Internal steps

Not contract defs: the control plane still calls them through `factory.jh` until the stages take their work over.

- [`steps/land.jh`](steps/land.jh) — **[host]**. `validate_landed` validates the workflows after Integrate landed a change to them, rolling the clone back when they would not load; `land_merge` lands a resolved sync as a merge and validates. The validation is also what Settings saves run.
- [`support/sync_resolve.jh`](support/sync_resolve.jh) — agent. `resolve_sync`: resolves a sync conflict in a scratch clone and runs the test recipe.
- [`host/pull_into.jh`](host/pull_into.jh) — **[host]**. The fast-forward Ship falls back to when `ship` is not served. Output: `{head}`.

## Schedules

Customization, not contract: examples to use, change or delete. The factory knows none of them by name; a schedule in `factory.json` names the def `factory.jh` exports and the worker it runs on (docs/schedules.md). The audits are read-only agent jobs that return `{source, summary, findings}`, and the factory files each finding for triage. The GitHub import runs on the host worker, which holds the tracker token and `FACTORY_API`, the file with the factory's API address and the workflows' token.

- [`schedules/security_audit.jh`](schedules/security_audit.jh) — agent. Inputs: profile, budget, scope. Output: findings.
- [`schedules/docs_parity.jh`](schedules/docs_parity.jh) — agent. Input: docs paths. Output: findings.
- [`schedules/improvement_audit.jh`](schedules/improvement_audit.jh) — agent. `dependency_audit` and `code_health`. Output: findings.
- [`schedules/chaos.jh`](schedules/chaos.jh) — agent, and only outside a container. Output: one finding, or none.
- [`schedules/github_issues.jh`](schedules/github_issues.jh) — **[host]**. `import_github_issues`: lists open issues, files each through `POST /api/issues` with `external`, then reads `GET /api/issues?external=github&unreported=1` and, with write_back "yes", comments each outcome back and marks it reported. Output: `{summary}`.

## Host

Scripts only. They run on the host worker, which writes the clone and holds tokens. Ship, Sync and Undo are stages, above.

- [`host/save_files.jh`](host/save_files.jh) — **[host]**. Inputs: a directory of edited files and a message. Output: `{commit, files}`. Validates before the commit.
- [`host/capacity.jh`](host/capacity.jh) — **[host]**. Input: credential names. Output: `{ok, why, tiers, readings}`.

## Support

Not stages.

- [`support/assistant.jh`](support/assistant.jh) — agent, no tools. The Help page's question. `ask` in `factory.jh` sets the flags that remove the tools.
- [`support/doctor.jh`](support/doctor.jh) — agent, no tools. One diagnosis of a hung run.
- [`support/runtime.jh`](support/runtime.jh) — no agent. `selfcheck`, `run_command` (an example a schedule names to run a shell command in a scratch clone, without a credential), and `agent_ping`.

## Lib

- [`lib/tests.jh`](lib/tests.jh) — the check command, as the factory passes it. Do not paste a command into this file.
- [`lib/agents.jh`](lib/agents.jh) — roster, limits, `deep_from_risk`, stage budgets; `pick`, `cross_pick`, `budget_note`.
- [`lib/usage.jh`](lib/usage.jh) — reads Claude's usage and whether Cursor can log in.
- [`lib/git.jh`](lib/git.jh) — scratch clones, patches, sync, merges, pull.
- [`lib/common.jh`](lib/common.jh) — JSON, skills index.
- [`lib/excerpts.jh`](lib/excerpts.jh) — how the builder names its `key_changes`.
- [`lib/prompts.jh`](lib/prompts.jh) — shared wording: effort, writing style, UI text rules, confidence rubric.
- [`lib/contract.jh`](lib/contract.jh) — the running factory's def contract, checked before a workflow change lands.
