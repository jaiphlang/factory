# The factory recipe

`factory.jh` exports the contract defs and calls the file for each one. A def's name and parameters stay here; what it does lives in the file it calls. [Workflows](../docs/workflows.md) is the convention a workflow set keeps. This page is the map of the files.

Four places are yours to change. The rest is the factory's own recipe.

- [`lib/tests.jh`](lib/tests.jh) runs the check command the factory passes in. Build, Check and a sync resolution call it.
- [`lib/agents.jh`](lib/agents.jh) chooses which agent takes which work.
- [`steps/ship.jh`](steps/ship.jh) is what Ship does after the pull.
- [`schedules/`](schedules) holds the scheduled jobs.

Jaiph applies the agent backend and the agent flags only from `factory.jh`, so those lines stay in the entry file.

## Steps

In pipeline order. Inputs are the def's parameters; the output is the JSON the def returns.

**Triage** — [`steps/triage.jh`](steps/triage.jh) — agent, read-only. Inputs: issue id, title, body, earlier context, capacity readings. Output: decision, kind, risk, tier, effort, priority, title, summary, plan, question, form, tasks.

**Build** — [`steps/build.jh`](steps/build.jh) — agent. Inputs: id, title, plan, feedback, the check command, a prior patch, tier, effort, readings. Output: the patch stats, the check result, and the builder's confidence. The patch is `changes.patch`.

**Check** — [`steps/check.jh`](steps/check.jh) — agent only when the replay conflicts. Inputs: id, title, plan, patch, the check command, mode (`review` or `rebase`), tier, effort, readings. Output: patch stats, check, conflicts, recommendation. `check_patch` and `review_merge` both call it. It runs [`lib/tests.jh`](lib/tests.jh) on the replayed tree. Several patches at once are [`steps/batch.jh`](steps/batch.jh): still Check, still the full recipe, no agent.

**Review** — [`steps/review.jh`](steps/review.jh) — agent, read-only. Inputs: id, title, plan, patch, the commit the check passed on, that check's result on this tree, tier, effort, readings. Output: recommendation, verdict, summary, notes, highlights, quality. Check calls it again after a resolved replay.

**Land** — [`steps/land.jh`](steps/land.jh) — **[host]**. Inputs: id, patch, base commit, kind (`flows` validates the workflows first). Output: `{commit}`. `land_merge` is the same file: it lands a resolved sync as a merge and validates.

**Ship** — [`steps/ship.jh`](steps/ship.jh) — **[host]**. Inputs: your checkout and branch. Output: `{head, refused, steps}`. The default only fast-forwards. A refused pull stops the flow before `after_pull`. The first line of the comment above `ship` in `factory.jh` is the button's subtitle.

## Schedules

Each file is one scheduled job, called with the readings (and the job's own arguments). They are read-only except the GitHub import, which holds the tracker token.

- [`schedules/security_audit.jh`](schedules/security_audit.jh) — agent. Inputs: profile, budget, scope. Output: findings.
- [`schedules/docs_parity.jh`](schedules/docs_parity.jh) — agent. Input: docs paths. Output: findings.
- [`schedules/improvement_audit.jh`](schedules/improvement_audit.jh) — agent. `dependency_audit` and `code_health`. Output: findings.
- [`schedules/chaos.jh`](schedules/chaos.jh) — agent, and only outside a container. Output: one finding, or none.
- [`schedules/github_issues.jh`](schedules/github_issues.jh) — **[host]**. `import_github_issues` lists issues; `comment_github_issue` posts one comment. The retired `import_issues` and `report_issue` call this file too.

## Host

Scripts only. They run on the host worker, which writes the clone and holds tokens. Land and Ship are steps, above.

- [`host/sync.jh`](host/sync.jh) — **[host]**. Inputs: your checkout and branch. Output: `status|head|upstream`.
- [`host/revert.jh`](host/revert.jh) — **[host]**. Input: the commit to undo. Output: `{commit}`.
- [`host/pull_into.jh`](host/pull_into.jh) — **[host]**. The fast-forward Ship falls back to when `ship` is not served. Output: `{head}`.
- [`host/save_files.jh`](host/save_files.jh) — **[host]**. Inputs: a directory of edited files and a message. Output: `{commit, files}`. Validates before the commit.
- [`host/capacity.jh`](host/capacity.jh) — **[host]**. Input: credential names. Output: `{ok, why, tiers, readings}`.

## Support

Not stages.

- [`support/flow_edit.jh`](support/flow_edit.jh) — agent. Changes only the workflows, from a written instruction.
- [`support/sync_resolve.jh`](support/sync_resolve.jh) — agent. Resolves a sync conflict in a scratch clone and runs the test recipe.
- [`support/assistant.jh`](support/assistant.jh) — agent, no tools. The Help page's question. `ask` in `factory.jh` sets the flags that remove the tools.
- [`support/doctor.jh`](support/doctor.jh) — agent, no tools. One diagnosis of a hung run.
- [`support/runtime.jh`](support/runtime.jh) — no agent. `selfcheck`, a command schedule's `run_command` (on the agent worker, without a credential), and `agent_ping`.

## Lib

- [`lib/tests.jh`](lib/tests.jh) — the check command, as the factory passes it. Do not paste a command into this file.
- [`lib/agents.jh`](lib/agents.jh) — roster, backends, models.
- [`lib/usage.jh`](lib/usage.jh) — reads Claude's usage and whether Cursor can log in.
- [`lib/git.jh`](lib/git.jh) — scratch clones, patches, land, sync, pull.
- [`lib/common.jh`](lib/common.jh) — JSON, scores, skills index.
- [`lib/prompts.jh`](lib/prompts.jh) — shared wording: effort, writing style, UI text rules, confidence rubric.
- [`lib/contract.jh`](lib/contract.jh) — the running factory's def contract, checked before a workflow change lands.
