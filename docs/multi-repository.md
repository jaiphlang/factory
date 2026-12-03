# Decision record: several repositories in one factory

**Summary.** Status: **decided: parent and child factories**, experimental (record written in 2026-11-23; decision in [Decision](#decision)). This record asks how one factory should serve several repositories, and whether the request holds: factory config per factory, Jaiph flows per repository with a fallback to the factory root. Short answer: yes, with three changes. Flows are chosen as a whole set, not def by def. A repository's own flows run only when the factory config allows it for that repository. The defs that run on the host worker always come from the factory. Repositories that depend on each other share one factory. Independent ones with their own owners stay on [child factories](factories.md). The recommendation below was not taken: the decision is option (b), and option (a) is not built for now. A smaller form of (a), [writable related repositories](#a-smaller-a-writable-related-repositories), is recorded and not pursued for now either.

## The request

One factory works on several repositories. `factory.json` belongs to the factory, not to a repository. Each repository may bring its own Jaiph flows. When it does not, the flows at the factory root are used, and the built-in ones when the root has none.

## What is global today

Today a factory and a repository are the same thing. Every part below assumes one workspace.

| Part | Today | Where |
|---|---|---|
| `factory.json` | Read from the repository's `.jaiph/factory` (or `FACTORY_CONFIG`). Settings commits it to the factory's one clone. | [Configuration](configuration.md), `server/workspace/config.mjs` |
| Project | One `project` name and one `workspace`. | `config.mjs` |
| Clone | One clone under `state/clone`, one base branch. Integrate, sync, undo and ship all use it. | [Pipeline](checking-and-landing.md#where-the-work-lands) |
| Ledger | One folder, one `history.csv`, `runs.csv` and `dispatch.csv`. | [Ledger](ledger.md) |
| Issue ids | One sequence, `I-0001` upward (`nextId` in `server/ledger/index.mjs`). References match `I-\d{4,}`. | `server/factory/stages.mjs`, `web/lib/format.js` |
| Budget and concurrency | `max_runs_per_day`, `max_agents`, `max_parallel_builds`, one landing at a time, one capacity gate. | [Pipeline](capacity.md#what-runs-at-once) |
| Flows | One `jaiph serve` on one flows directory (`flows`, default `.jaiph/factory/flows`). One agent container mounts the clone at `/repo:ro`. | [Workflows](workflows.md), `server/workers/index.mjs` |
| Patch gates | `.jaiph/` refusal, the `flowsRel` workflow-path rule and `sensitive_paths`, all relative to the one repository. | `server/core/patch.mjs`, `server/factory/settle.mjs` |
| Schedules, skills | One list of each, next to the flows. | [Schedules](schedules.md), [Workflows](workflows.md#skills) |

The request needs a "factory root", which does not exist yet. The cheapest root that changes nothing: **the workspace the factory starts in stays the root and the default repository.** Its `.jaiph/factory` holds `factory.json`, the root flows and the skills, as it does now. Other repositories are listed in it.

## Settings split

Factory-wide, as they are now: `policy.risk_threshold`, `auto_land`, `usage_gate`, `max_parallel_builds`, `max_runs_per_day`, `max_review_fixes`, `children`, `parent`, `worker_image`, `project`, the UI settings, and the agents and tiers in `lib/agents.jh`.

Per repository, falling back to the factory value:

| Key | Why per repository |
|---|---|
| `base_branch`, `check` | Each repository builds and tests differently. A repository with no check builds nothing, as today. |
| `docs_paths` | Layouts differ. |
| `context` | Related repositories differ. A sibling in the same factory can be named by id (see below). |
| `policy.sensitive_paths` | Paths are relative to a repository. They are **added** to the factory's list, never replace it, so a repository cannot narrow a gate. |
| `policy.auto_land_max_lines` | May be lowered per repository, never raised above the factory value. |
| Sandbox mounts | Which sibling repositories an agent may read. Read-only and declared, never inferred. |
| `flows` | Whether a repository's own flows are used at all (see below). |

A sketch, with no key final:

```json
{
  "repositories": [
    { "id": "api", "path": ".", "check": "npm test" },
    { "id": "web", "path": "~/work/web", "base_branch": "main", "check": "npm ci && npm test",
      "context": ["api"], "policy": { "sensitive_paths": ["deploy/"] }, "flows": "repo" }
  ]
}
```

Without `repositories`, the factory has one repository: the workspace, with the keys at the top level. That is today's file, read unchanged.

## Flow lookup

Proposed order: the repository's flows, then the factory root's flows, then the built-in flows shipped with the engine.

**Pick the whole set, not def by def.** One `jaiph serve` serves one directory. `factory.jh` must export every def in [contract.json](../contract.json), and defs import helpers (`lib/agents.jh`, `lib/usage.jh`) from the same set. Mixing a repository's `build` with the root's `triage` would join files that were never compiled or tested together. So the lookup takes the first directory whose `factory.jh` passes the contract check, and serves that set for the repository.

**The host defs never come from a repository.** `validate_landed`, `ship`, `save_files`, `capacity`, and any def a schedule runs with `"worker": "host"` (such as the GitHub import) run on the host worker. That worker writes the clone and holds tracker tokens and your stored logins. They always come from the root set. The engine already knows this list (`HOST_DEFS`).

### Threat notes for repository flows

A flow is code the factory runs with its own trust. A repository's flows are written by whoever can push to that repository, who may not be the person running the factory.

- **A flow can weaken a gate.** The build def runs the tests, and Integrate replays the patch and runs the full check. A repository flow could skip the check or report it as passed. **Answer:** repository flows are off by default. Each repository turns them on with `"flows": "repo"` in the factory's own config, which only the factory owner edits. The control plane decides what may merge from the patch text, never from a flow's claim ([pipeline](gates.md#when-a-patch-lands-without-you)), and that does not change.
- **A flow can reach credentials.** Agent defs see the Claude credential, as they do today. Host defs would also see tracker tokens and git push rights. **Answer:** host defs come only from the root (above). Agent defs run in that repository's own container (below).
- **A flow change is a gate change.** Today a patch that touches `.jaiph/` or the `flows` directory is refused, or always needs a human. **Answer:** run both rules per repository, against that repository's own `flowsRel`. The root's rules stay as they are. A landed or synced change to a repository's flows is validated like a workflow edit (compile, contract, flow tests), restarts only that repository's worker, and rolls back when it fails.
- **A synced commit can bring new flows.** Your own commits to a repository reach the factory through `sync`, with no review. **Answer:** when a sync changes a repository's flows, the factory holds that repository until a human approves the new flow set, as it does for a workflow edit. The root is your own repository and stays as it is.
- **Untrusted text stays data.** Flows from a repository are code, not text. Issue text, tracker items and sibling repositories' files stay data in every prompt. A repository flow cannot change how the control plane marks untrusted input, because that marking happens before any def is called.

## Dependent and independent projects

| | (a) One factory, `repositories` list, `repo` on each issue | (b) Parent and child factories, delegation (exists today) |
|---|---|---|
| Cross-repository issue | Triage splits it into one issue per repository and links them with `after`. Ids are global, so `after` works across repositories. | The parent delegates each part to a child. There is no `after` between children, and each child sees only its own backlog. |
| Ordering | `after` waits for the other issue to be **done**, meaning landed in its repository's factory clone. The waiting build sees that commit only if its repository mounts the sibling's factory clone, not your checkout. | A human orders it by hand. |
| Atomic landing | None. Each repository lands alone, and Undo on one does not undo the other. | None. |
| Fairness and budget | One daily budget and one capacity gate, shared. Needs fair order between repositories (below). | Each child has its own budget and gate, and all of them draw on the same Claude plan with no shared view. |
| Patch and sandbox isolation | One clone, one landing queue and one agent container **per repository**, each mounting only its own repository and its declared siblings. | Complete: separate processes, ledgers and containers. |
| Trust | One owner and one set of gates. | Each child has its own owner, token and gates. Untrusted issues cannot be delegated. |
| UI | One place to see everything, with a repository filter. | The Factories tab, one UI per child. |

**Recommendation.** Use (a) for repositories that change together, such as an API and its client, under one owner. Keep (b) for independent projects, or for different owners or trust levels. (b) already works and needs nothing new. The request's real need is ordering and one backlog across dependent repositories, and only (a) gives that.

### Details of (a)

- **Issue ids** stay one global sequence. References, links and `after` keep working, and no id format changes. A per-repository prefix (`API-0007`) would break every stored reference and the `I-\d{4,}` matchers.
- **Issue repository.** Triage picks it. A human can change it while the issue is not built yet. A workflow edit names the repository whose flows it edits, or the root.
- **Scheduling.** Within one priority, take repositories in turn, oldest first in each, so one busy repository cannot starve another. The daily budget and `max_parallel_builds` stay factory-wide. An optional per-repository cap on daily runs may be added later, if the open question below asks for it.
- **Landing queue.** One per repository, because each writes only its own clone. Different repositories can land at the same time.
- **Schedules** take an optional `repo`, defaulting to the default repository. An audit is about one repository.
- **Import schedules** name the repository their tracker items go to.
- **Skills** follow the flow set that serves the repository.
- **UI** (expert profile, [ui-density](../skills/ui-density/SKILL.md)). With one repository, nothing new shows. With more: a repository selector in the header (All, or one) that filters the lists, Floor and search. A repository badge on issue rows only while the selector is on All. A repository field on New issue, defaulting to the last one used. The Floor keeps one set of stations and shows the filtered counts. Settings gains a Repositories group.

## Decision

Repositories are served by **child factories, one per repository, coordinated by a parent** (option (b)). One factory for several repositories (option (a)) is not built for now. The record above stays as written, as the analysis behind the decision.

Reasons:

- (b) already works. Each child keeps its own clone, ledger, landing queue, budget, token and sandbox, so nothing about stored data, sandboxing or the patch gates has to change.
- (a) touches all three high-risk areas at once: the issue file format, the worker sandbox and the patch gates, plus the trust rules for repository-supplied flows.
- The gaps that make (b) awkward for dependent repositories (ordering across children, reading a sibling's code, one policy, one needs-action list) can be closed on top of it, without a second model of "repository".

Revisit (a) if any of these holds:

- Closing those gaps leaves cross-repository work still hard to follow or order.
- Several repositories need to land together as one change.
- The number of children makes running one factory per repository too costly.
- One daily budget and one capacity gate across repositories is needed, and the parent cannot provide it.

### A smaller (a): writable related repositories

Considered on 2026-12-02 and **not pursued for now**. Recorded so a revisit of (a) starts here.

The idea: keep one set of flows, from the root, and let some [related repositories](configuration.md) (`context`) also receive patches. Agents already read related repositories and never write any repository; they only produce patches. So the sandbox needs nothing new: one agent container serves every repository, and a run makes its scratch copy from whichever one the issue targets. With no repository-supplied flows there are no new trust rules either. That removes follow-up drafts 5 and 6 (one container per repository, flow lookup) from (a).

What it still needs is everything after the patch, all of which assumes one repository today:

| Part | Today | For each writable repository |
|---|---|---|
| The factory's copy | One clone keeps landed, unshipped commits. A related repository is a throwaway checkout, reset every 15 minutes. | A real clone that keeps landed commits, takes your pushes (sync), and supports Undo and Ship |
| Integrate | Replays the patch on the clone and runs `check` | A `check` per repository, and that repository's toolchain in the worker image |
| Patch gates | `.jaiph/`, `sensitive_paths` and `auto_land_max_lines`, relative to one repository | Per repository; a patch names its repository |
| Ledger | One patch per issue | A `repo` field on the issue (a stored-format change), or several patches per issue |
| Landing queue, Undo, Ship | One of each | One per repository |
| Triage | Plans for one repository | Picks the target repository, or splits the issue |

How much work it is depends on one choice:

- **One issue, one repository.** Triage splits cross-repository work into issues linked with `after`. Each issue keeps one patch, one gate run and one Undo. This is drafts 1-4 and 7 with one container and root flows.
- **One issue, several repositories.** Several patches per issue, an Integrate that applies them together and runs a combined check (a client's tests against the new API), and an Undo that reverts all of them. This is what (b) cannot give, and the expensive part.

A config sketch, with no key final: a related repository opts in with `"writable": true` and brings its own `base_branch` and `check`. Entries without it stay read-only, as now.

## Migration and backward compatibility

A single-repository factory keeps working with no config edits:

- No `repositories` key means one repository, the workspace, with its id taken from `project`. Every key is read where it is read today.
- **Issue files** gain an optional `repo` header field. A file without one belongs to the default repository, so old ledgers load unchanged. An older factory would ignore the field, so a downgrade loses only the routing. This is a stored-format change.
- **CSV logs** do not change. Each row names an issue, and the issue names its repository. Schedule runs name their schedule, and the schedule names its repository.
- **Patches** stay `patches/<id>.patch`, one per issue.
- **Clones.** The default repository keeps `state/clone`. Others go to `state/clones/<id>`. Nothing moves.
- **API.** Lists take an optional `?repo=`. Without it, the answer is the same as today.

## Open questions for the requester

1. Are all the repositories yours, with one set of people pushing to them? If not, are repository flows needed at all, or are the root flows enough?
2. Do you need a change across repositories to land as one, or are ordered landings with separate Undo enough?
3. Should one repository be able to use up the whole daily budget, or do you want per-repository caps?
4. How many repositories do you expect? Each one adds a clone, a landing queue and, under Docker isolation, a running container.
5. Is the root your main repository (the plan here), or a separate repository that holds only the factory?
6. Must a repository's agents read their siblings' newest factory-landed code, or is your pushed branch enough?

## Follow-up issue drafts

Open them in this order, and only after the questions are answered. Every **high** one changes stored data, sandboxing or the patch gates, and needs a human at plan and patch.

| # | Draft | Risk |
|---|---|---|
| 1 | Config: read `repositories` with per-repository keys and the fallback and merge rules above. Validate the file and keep today's file as one repository. No behaviour yet. | medium (5) |
| 2 | Ledger: optional `repo` on issues, default repository when it is missing, `?repo=` on the list APIs. | **high** (stored format) |
| 3 | Clones: one clone per repository for Integrate, sync, undo and ship, and one landing queue per repository. | **high** (patch gates, landing) |
| 4 | Patch gates per repository: the `.jaiph/` and workflow-path rules against each repository's `flowsRel`, with additive `sensitive_paths`. | **high** (patch gates) |
| 5 | Agent workers: one `jaiph serve` container per repository, each mounting its own clone and its declared siblings read-only. | **high** (sandboxing) |
| 6 | Flow lookup: whole-set lookup with the contract check, `"flows": "repo"` opt-in, host defs only from the root, and a hold on synced flow changes. | **high** (flow gates, trust) |
| 7 | Triage across repositories: the repository list and backlog in the prompt, splits per repository with `after`, and the sibling factory clone as context. Changes `contract.json`. | **high** (contract, flows) |
| 8 | Scheduling: take repositories in turn within a priority, and add optional per-repository run caps if question 3 asks for them. | medium (4) |
| 9 | Schedules and skills: an optional `repo` on each. | medium (4) |
| 10 | UI: the repository selector, filters, badge, New issue field, Floor counts, and the Settings group. | low (3) |
| 11 | Docs: move the settled rules into their owner pages and mark this record accepted. | low (1) |
