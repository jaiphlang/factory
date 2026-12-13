# The workflow contract

**Summary.** The factory runs an issue through a fixed set of stages, and each stage is one Jaiph flow file in your repository's workflows. The factory calls only each stage's entry point with the inputs below and acts on the result it returns. Everything inside a stage file (replaying a patch, resolving a conflict, running tests, choosing a model, cleaning up) is yours to change. This page is that contract: the stages, their inputs and results, and the conventions that hold them together. `contract.json` is the machine-readable copy; a workflow change that breaks it is refused before it goes live.

## How the factory calls your workflows

`flows/factory.jh` is the entry the factory serves. It exports one def per stage, named as below, and each one calls `main` in that stage's file, for example `flows/integrate.jh`. Keep the names and parameters of these defs; change anything inside the stage files. Every stage returns JSON whose first field is `status`, and the factory branches on `status` alone: a result without one of the stage's statuses is a failed run, and the issue waits in Needs attention. Agent steps use Jaiph's typed `prompt … returns "{…}"`, with string enums for status-like fields and arrays of records for lists, so the shape is checked by the language. An answer that does not match fails the run without a retry, naming the field; scripts add the deterministic fields (the patch, its stats, `base_sha`).

```text
New → Triage → Plan → Build → Review → Integrate → Done        Closed
                (you)          (you)     ↑ merge queue          (rejected, undone, split)
Ship takes Done work out. Sync brings your main in. Undo takes a landed issue out.
```

The Floor shows these circles. Approving a plan happens in Plan and approving a patch in Review; issues waiting on you are marked "Needs you".

## The issue stages

| Stage | File | The factory passes | `status` | Then |
|---|---|---|---|---|
| triage | `flows/triage.jh` | `id, title, body, context, readings` | `planned`, `split`, `needs_info`, `declined` | `tasks` (each: title, kind, safety, tier, effort, priority, summary, plan, after, existing, child, workflow), `question`, `form`, `reason` |
| build | `flows/build.jh` | `id, title, plan, feedback, check_cmd, prior_patch, tier, effort, readings` | `built`, `needs_info`, `failed` | the patch (artifact `changes.patch`), `base_sha`, stats (`files`, `insertions`, `deletions`), `check` (`passed`, `failed`, or `not_run` when the affected-test selection skipped; with `check_reason` then), passed to review as `tests`, `confidence_score`, `confidence_reason`, `confidence_note`, `assumptions` (each `{text}`), `key_changes` (each `{path, start, end, note}`), `question`, `reason` |
| rewire | `flows/rewire.jh` | `id, instruction, feedback, prior_patch, readings` | as build | as build; the patch changes only the workflows and always waits for a person |
| review | `flows/review.jh` | `id, title, plan, patch, base_sha, tests, tier, effort, readings` | `approve`, `reject`, `unsure` | `reason`, `summary`, `notes`, `quality_score`, `quality_note`, `confidence_agreement`, `key_changes` (`[]` keeps the builder's) |
| integrate | `flows/integrate.jh` | `ids, patches, plans, base_sha, tier, effort, readings` | `landed`, `failed`, `unresolved`, `interrupted` | `commits` (one per landed issue), `base_sha`, `failed_id`, `output`, `changed` (each `{id, patch}`), the artifact `landed.bundle` |
| ship | `flows/ship.jh` | `commit, target, branch` | `shipped`, `refused`, `failed` | `commit`, `steps` (one line per step), `reason` |

**triage** reads a request and decides what it is. `planned` is one new task; `split` is several `tasks`, or one folded into an existing issue (`existing`). `needs_info` asks `question` (with an optional `form`); `declined` says why in `reason`. A task with `workflow` true changes the factory's workflows under `.jaiph/`: it becomes a workflow edit, built by rewire, with safety 1 and its plan held for a human. Only a literal `true` counts; a triage that leaves the field out plans ordinary issues, as before.

**build** writes the patch for an approved plan and runs the tests that cover it. It never runs the whole suite: Integrate does, once. Only `built` has a patch; `needs_info` asks the requester `question`, and `failed` goes to Needs attention with `reason`. **rewire** is build for the factory's own workflows; the answer to its question goes to its next attempt, not to triage.

**review** judges the builder's patch against the plan while it is fresh. With `approve` and the gates satisfied, the patch goes to Integrate by itself; `reject` sends it back to build with the notes (a few rounds, then it waits for you); `unsure`, or a gate that holds it, waits for you in Review.

**integrate** is the merge queue. The factory hands it approved patches in landing order (one, or a batch): `ids`, `patches` (patch files, each carrying its commit message) and `plans` (plan files), one line per issue. The shipped default replays them onto current main, resolves a conflict with an optional agentic `recover`, runs the full tests once (`lib/tests.jh`, scope `full`), and commits each passing patch, publishing the commits as the git bundle `landed.bundle`; the factory checks its clone is still at `base_sha` and fast-forwards it to them. A failing batch is bisected: the passing patches land, the failing one goes back to Build with the output. If resolving a conflict changed a patch's own lines (not only the code around them), that patch and the ones after it do not land; it is returned in `changed` with its replayed patch, and the factory sends it back to Review, because what was approved is no longer what would land. `landed` means every patch up to the end, or up to the one in `changed`, landed.

**ship** takes landed work where it needs to go: deploy, publish, push, restart, or pull into your checkout. The shipped default only pulls into your checkout; replace or extend `main` with your own steps. Ship runs when you press the button or on a schedule, never by itself after a landing.

## History operations on the clone

Only Integrate, these two stages and UI saves write to the factory's clone, and history stays linear.

| Stage | File | The factory passes | `status` | Then |
|---|---|---|---|---|
| sync | `flows/sync.jh` | `upstream, branch, feedback, readings` | `in-sync`, `fast-forwarded`, `rebased`, `unresolved` | `head`, `rewritten` (old → new commit), `summary`, the artifact `synced.bundle` (`bundle`) |
| undo | `flows/undo.jh` | `id, commit, shipped, readings` | `undone`, `needs_change` | `rewritten`, the artifact `undone.bundle` (`bundle`); or `patch`, the artifact `undo.patch`, written on `base_sha` |

**sync** brings your main into the clone. `upstream` is your main's commit, which the factory has fetched into the clone. When the clone has nothing unshipped, or every unshipped commit has an equivalent patch on your main (a history rewrite), it moves to your main as `fast-forwarded`, with `rewritten` mapping each such commit to its equivalent; otherwise it rebases the remaining unshipped commits onto your main, resolving a conflict with an optional agentic `recover`. `unresolved` waits for you and holds all landing until then. The factory updates each landed issue's commit from `rewritten`.

**undo** is the Undo action. An unshipped commit is dropped from the clone (with `recover` if a later commit built on it). A shipped one cannot be rewritten, so undo returns `needs_change` with the inverse patch; the factory files it as "Undo I-0042", which goes Review → Integrate → Ship like any change. The undone issue shows as Undone.

## What the factory itself needs

| Def | The factory passes | What it is for |
|---|---|---|
| `save_files` | `source_dir, message` | Commits files saved in the UI (Settings, the Flows editor, skills, schedules), validating workflows first. Writes directly; a setting applies at once. |
| `capacity` | `credentials` | Reads each provider's usage; becomes the `readings` every agent stage receives. |
| `capacity_quota` (optional) | `credentials, out_of_quota` | Called instead of `capacity` when the workflows export it. `out_of_quota` is a JSON object (as a string, like every argument) that maps each provider marked out of quota (one of its prompts failed on a usage limit) to the time of the mark, so the check can skip it and choose the next agent of the tier. Returns what `capacity` returns. `capacity` stays required until a later release. |
| `selfcheck` | | Start-up check that the workflows load and the workers answer. |
| `agent_ping` | `readings` | Confirms an agent answers (the Settings health check). |
| `ask` (optional) | `question, history, context, readings` | The Help page's assistant, read-only. Returns `{answer}`. |
| `doctor` (optional) | `symptom, run_id, run_def, issue, tail, readings` | Diagnoses a run the watchdog flagged as hung. |

## Customization, not contract

Integrations are ordinary flows your repository chooses; the factory names none of them. Schedules run any exported def on a cron. Flows talk to the factory through its HTTP API ([API](api.md), and `/llms.txt` for agents): `POST /api/issues` files an issue, with `external` (`{type, id, url, trusted}`) so the gates hold untrusted authors for a person, and with `source: "audit:<name>"` for audit findings. A flow on the host worker finds the API's address and a token that opens only the issue calls through `FACTORY_API` ([schedules](schedules.md#reaching-the-factorys-api)); the shipped audits run where agents run, without it, and return their findings instead, which the factory files as `audit:<source>` issues the same way. The shipped examples are the GitHub import and write-back and the audits (security, docs parity, dependency, code health, improvement, chaos); use, change or delete them.

## Conventions

**Landed commits.** One commit per issue, the issue title as subject, authored by Jaiph Factory (a setting). Trailers keep the people traceable:

```text
Issue: I-0258
Requested-by: <person, or the channel: inbox, api, github:login, audit:docs>
Approved-by: <login, token name, or human; only when a person approved>
Built-by: claude:opus
```

**Usage and budgets.** The factory passes `readings` to every agent stage: per provider, `{logged_in, quota: {session, week}, out_of_quota, spend}`. That is whether it is logged in, the `quota` the provider reports (Claude's session and week percentages), `out_of_quota` for 30 minutes after a prompt failed on quota, and the `spend` it counted from run journals per stage (prompt minutes), `{today, week}`. Your policy is named constants in `flows/lib/agents.jh`, for example:

```jaiph
const claude_session_max_percent = "90"
const claude_week_max_percent    = "95"
const deep_claude_week_max_percent = "85"   # deep work stops earlier
const deep_up_to_safety          = "4"      # build on the deep tier up to this safety
const budget_build_minutes       = "90"     # told to the agent, enforced on the run
```

The factory reads `deep_up_to_safety` and the `budget_<stage>_minutes` constants from that file in its clone: it passes build and review `tier` by the issue's safety (an older `deep_from_risk` R is read as 11 − R this release), and the review runs on the other tier. A step takes the first provider in its tier that is logged in, not out of quota and within every limit; otherwise it fails with `waiting for capacity: <the rule that failed>`, and the issue waits for capacity. A run that passes its time budget is stopped, not retried, and waits for you with its partial work kept as a run artifact ([capacity](capacity.md#capacity-gate)).

**Changing the contract.** A workflow change that removes a stage def or changes its parameters is refused before it lands, with the stage and parameter named. Results may carry extra fields; the factory reads only those listed here.

## Related

- [The pipeline](pipeline.md): states, gates and what each station shows.
- [Workflows and skills](workflows.md): adopting, editing and testing the workflows.
- [Scores](scores.md): confidence and quality, and how the gates use them.
