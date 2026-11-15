# The pipeline and its gates

**Summary.** An issue moves through triage, build, review & merge, and landing. Each stage is one Jaiph def and one run, the product of a build is a git patch, and a human decides wherever a guardrail does not pass. This page is the owner of the stages, the states, and the rules for merging without a human.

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

**One run per unit of work.** Each stage is one exported def in `.jaiph/factory/flows/factory.jh`, called over [`jaiph serve`](https://jaiph.org/how-to/serve). A def takes strings and returns one JSON object. It knows nothing about issue states or schedules, so each one also works by hand with `jaiph run` or as an MCP tool.

| Def | Agent? | What it does |
|---|---|---|
| `triage` | yes, read-only | Decides plan / ask / decline, rates risk, writes the plan. |
| `build` | yes | Implements the plan in a scratch clone, runs the check command with up to three repair attempts, and leaves `changes.patch`. |
| `review_merge` | yes | Replays the patch on the newest commit, resolves conflicts, reruns the check, and a reviewing agent recommends merge, reject, or unsure. One issue at a time. |
| `edit_flows` | yes | Changes the factory's own workflows from a written instruction. May read everything, may change only `.jaiph/`. |
| `land` | **no** | Commits the reviewed patch to the factory's clone. Refuses if the clone moved since the review. |
| `sync`, `revert`, `pull_into`, `save_files` | **no** | Take your new commits; undo a landed issue; fast-forward your checkout; commit a file edited in the UI. |
| `import_issues`, `report_issue` | **no** | Connectors: list a tracker's issues; comment on one. |
| `security_audit` | yes, read-only | Runs the vendored [security-audit skill](../skills/security-audit/SKILL.md) (Cloudflare, MIT) and converts its findings. |
| `docs_parity`, `dependency_audit`, `code_health` | yes, read-only | The other scheduled audits. |
| `claude_usage` | no | Reads `claude -p "/usage"` for the usage gate. |

```
proposed ─accept─▶ queued ─triage─▶ plan_review ─approve─▶ ready ─build─▶ built
                      ▲   └─ask─▶ needs_info ─answer─┘   (low risk skips plan review)

built ─review & merge─▶ review ─approve─▶ approved ─land─▶ done ─undo─▶ reverted
                └─ low risk, agent says merge, guardrails pass ─┘
```

A failed run parks the issue in **Needs attention** with the error. You choose retry, send it back to the builder, or reject. The factory never retries on its own, except for a run that stopped on a Claude usage limit: that one goes back in line.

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
- triage rated the issue low risk,
- the reviewing agent recommends merge,
- the check command passes on the patch replayed on the newest commit,
- the patch changes at most `policy.auto_merge_max_lines` lines (default 200),
- it touches no sensitive path: CI configuration, Dockerfiles, dependency manifests and lockfiles, `.env` files, anything under `.jaiph/`, or a prefix you list in `policy.sensitive_paths`.

Anything else waits for you, with the reasons shown on the issue.

**What you approve is the exact change.** If the clone moves before the patch lands, the patch is replayed. A clean replay keeps your approval; a replay that changes the content comes back to you. A landed issue has an **Undo** button that adds a revert commit.

Also: a **Pause** switch, a **daily budget** of agent runs (default 40 per 24 hours), and a dismissed finding stays dismissed (audits dedupe by fingerprint).

### Claude usage gate

Before starting agent work the factory reads your Claude usage. Above the threshold (default 90% of the session or of the week) it holds the line: runs in flight finish, nothing new starts, and it checks again every ten minutes. If usage cannot be read, it holds too; you can turn the gate off on the Settings page.

## Where the work lands

The factory never writes to the checkout you work in. It keeps its own clone under `.jaiph/factory/state/clone` and commits there, on your base branch.

- Get the commits with `git pull <clone path> <branch>`, or the **Pull into my checkout** button (fast-forward only, and only when your checkout is clean and on that branch).
- The clone takes your new commits by itself before each merge. If both sides changed the same lines, merging stops and the Floor page tells you.
