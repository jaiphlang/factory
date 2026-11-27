# The factory recipe

`factory.jh` is the registry: it exports one def per stage of the contract, named as in `contract.json`, and each one passes its parameters, `readings` included, to `main` in that stage's file. A def's name and parameters stay in `factory.jh`; what a stage does lives in its file. [The workflow contract](../docs/contract.md) is the convention a workflow set keeps. This page is the map of the files.

Four places are yours to change. The rest is the factory's own recipe.

- [`lib/tests.jh`](lib/tests.jh) runs the project's check command. Build gets it passed in; Integrate reads it from factory.json (`check_command`).
- [`lib/agents.jh`](lib/agents.jh) chooses which agent takes which work, within which limits, and how many minutes each stage may take.
- [`ship.jh`](ship.jh) is what Ship does: deploy. The default pulls the shipped commit into your checkout; replace or extend its `main`.
- [`schedules/`](schedules) holds the scheduled jobs.

Each stage file chooses its agent in `lib/agents.jh` and sets `agent.backend` and `agent.model` in the config block of a small `*_on` helper. Jaiph applies a backend or agent flags from an imported file only with `JAIPH_AGENT_BACKEND_IMPORT_UNLOCK`, `JAIPH_AGENT_CLAUDE_FLAGS_IMPORT_UNLOCK` and `JAIPH_AGENT_CURSOR_FLAGS_IMPORT_UNLOCK` set to `1`, which both workers do. `integrate` still chooses in `factory.jh`. Sync and undo pick the deep tier in [`lib/history.jh`](lib/history.jh), only when a replay conflicts.

## Stages

One file per stage, at the top of `flows/`, each with `export def main`. In pipeline order. Inputs are the stage's parameters; agent stages also take `readings` and pick their agent from it; the output is the JSON the stage returns.

**Triage** — [`triage.jh`](triage.jh) — agent on the quick tier, read-only. Inputs: issue id, title, body, earlier context. Output: decision, kind, risk, tier, effort, priority, title, summary, plan, question, form, tasks.

**Build** — [`build.jh`](build.jh) — agent. Inputs: id, title, plan, feedback, the check command, a prior patch, tier (by risk), effort. Output: the patch stats, the check result, and the builder's confidence. The patch is `changes.patch`.

**Rewire** — [`rewire.jh`](rewire.jh) — agent. Build for the factory's own workflows: changes only the workflows, from a written instruction.

**Review** — [`review.jh`](review.jh) — agent on the other tier from the build. Inputs: id, title, plan, the builder's patch, the commit it was built on, the builder's tests outcome, the build's tier, effort, readings. Output: recommendation, verdict, summary, notes, highlights, quality. Runs right after the build.

**Integrate** — [`integrate.jh`](integrate.jh) — the merge queue; an agent only when a replay conflicts. Inputs: issue ids, patch files and plan files (one line each, in landing order), the commit to integrate onto, model, effort. Replays the patches, resolves a conflict (`recover`), runs [`lib/tests.jh`](lib/tests.jh) once on the combined tree (the check command from factory.json, or the flow tests when only the workflows change) and the contract check, bisects a failing batch. Output: status (`landed`, `failed`, `unresolved`), commits, base, failed id, output, changed; the landed commits are the artifact `landed.bundle`.

**Ship** — [`ship.jh`](ship.jh) — **[host]**. Inputs: the commit to ship, your checkout and its branch. Output: `{status: shipped | refused | failed, commit, steps, reason}`, `steps` one line per step. The default pulls the commit into your checkout and refuses when it cannot fast-forward. The first line of the comment above `ship` in `factory.jh` is the button's subtitle.

**Sync** — [`sync.jh`](sync.jh) — an agent only when a replay conflicts. Inputs: your commit (`upstream`, fetched into the clone by the factory), the branch, your note on an earlier attempt, readings. Fast-forwards when the clone has nothing unshipped, else rebases the unshipped commits onto your commit in a scratch clone with `recover` on a conflict. Output: `{status: in-sync | fast-forwarded | rebased | unresolved, head, rewritten, summary, bundle}`; a rebase's commits are the artifact `synced.bundle`, and the factory moves the clone.

**Undo** — [`undo.jh`](undo.jh) — an agent only when a replay conflicts. Inputs: issue id, its commit, `shipped` ("true" when your checkout has the commit), readings. Drops an unshipped commit, replaying the commits after it (artifact `undone.bundle`); otherwise writes the inverse patch as the artifact `undo.patch`. Output: `{status: undone | needs_change, head, rewritten, patch, base_sha, summary}`.

## Internal steps

Not contract defs: the control plane still calls them through `factory.jh` until the stages take their work over.

- [`steps/land.jh`](steps/land.jh) — **[host]**. `validate_landed` validates the workflows after Integrate, a sync or an undo moved the clone to commits that change them, rolling the clone back when they would not load. The validation is also what Settings saves run.

## Schedules

Customization, not contract. Each file is one scheduled job, called with the readings (and the job's own arguments). They are read-only except the GitHub import, which holds the tracker token.

- [`schedules/security_audit.jh`](schedules/security_audit.jh) — agent. Inputs: profile, budget, scope. Output: findings.
- [`schedules/docs_parity.jh`](schedules/docs_parity.jh) — agent. Input: docs paths. Output: findings.
- [`schedules/improvement_audit.jh`](schedules/improvement_audit.jh) — agent. `dependency_audit` and `code_health`. Output: findings.
- [`schedules/chaos.jh`](schedules/chaos.jh) — agent, and only outside a container. Output: one finding, or none.
- [`schedules/github_issues.jh`](schedules/github_issues.jh) — **[host]**. `import_github_issues` lists issues; `comment_github_issue` posts one comment.

## Host

Scripts only. They run on the host worker, which writes the clone and holds tokens. Ship, Sync and Undo are stages, above.

- [`host/save_files.jh`](host/save_files.jh) — **[host]**. Inputs: a directory of edited files and a message. Output: `{commit, files}`. Validates before the commit.
- [`host/capacity.jh`](host/capacity.jh) — **[host]**. Input: credential names. Output: `{ok, why, tiers, readings}`.

## Support

Not stages.

- [`support/assistant.jh`](support/assistant.jh) — agent, no tools. The Help page's question. `ask` in `factory.jh` sets the flags that remove the tools.
- [`support/doctor.jh`](support/doctor.jh) — agent, no tools. One diagnosis of a hung run.
- [`support/runtime.jh`](support/runtime.jh) — no agent. `selfcheck`, a command schedule's `run_command` (on the agent worker, without a credential), and `agent_ping`.

## Lib

- [`lib/tests.jh`](lib/tests.jh) — the check command, as the factory passes it. Do not paste a command into this file.
- [`lib/agents.jh`](lib/agents.jh) — roster, limits, `deep_from_risk`, stage budgets; `pick`, `cross_pick`, `budget_note`.
- [`lib/usage.jh`](lib/usage.jh) — reads Claude's usage and whether Cursor can log in.
- [`lib/git.jh`](lib/git.jh) — scratch clones, patches, rollback, saved files.
- [`lib/history.jh`](lib/history.jh) — rewriting the factory's history for sync and undo: replay, `recover`, the bundle, the inverse patch.
- [`lib/common.jh`](lib/common.jh) — JSON, scores, skills index.
- [`lib/prompts.jh`](lib/prompts.jh) — shared wording: effort, writing style, UI text rules, confidence rubric.
- [`lib/contract.jh`](lib/contract.jh) — the running factory's def contract, checked before a workflow change lands.
