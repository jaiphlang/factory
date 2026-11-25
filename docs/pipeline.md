# The pipeline and its gates

**Summary.** An issue moves through triage, build, agent review, merge, and landing. Each stage is one Jaiph def and one run, the product of a build is a git patch, and a human decides wherever a guardrail does not pass. This page is the owner of the stages, the states, and the rules for merging without a human.

```
                           you
                            │  approve plan · approve patch · undo
                            ▼
┌───────────────── control plane ─────────────────┐       ┌──────────── agent worker ────────────┐
│ intake + ledger  cron clock   web UI + API      │ HTTP  │ jaiph serve .jaiph/factory/flows     │
│ state machine, gates, guardrails                │──────▶│ triage · build · review_patch        │
│ reads every patch as data                       │       │ review_merge · edit_flows · audits   │
└───────────────┬─────────────────────────────────┘       │ repository: read-only   output: patch│
                │ HTTP                                    └──────────────────────────────────────┘
                ▼
        ┌──────── host worker ────────┐
        │ sync · land · revert        │   scripts only, no agent, no key
        │ save_files · pull_into      │   the only writer of the factory's clone
        │ capacity                    │   reads agent usage with your stored logins
        └─────────────────────────────┘
```

**One run per unit of work.** Each stage is one exported def in `.jaiph/factory/flows/factory.jh`, called over [`jaiph serve`](https://jaiph.org/how-to/serve). A def takes strings and returns one JSON object. It knows nothing about issue states or schedules, so each one also works by hand with `jaiph run` or as an MCP tool. The factory's own code can expect a def the clone's workflows do not have yet, so before calling one it checks the defs the workers serve (`needsDef` in `server/factory/stages.mjs`). A missing def is never a tick error: a stage waits on its issue with one note ("waiting for the workflows to have the build def, …") and adds no history, anything else that needs it is skipped while the rest of the tick goes on, and `missing_defs` in `/api/status` and a banner name it in one sentence. A missing `review_patch` is the exception: the merge step reviews the patch, as before the separate review. All of it resumes once the defs are read again after the workflows change.

| Def | Agent? | What it does |
|---|---|---|
| `triage` | yes, read-only | Reads the request against the backlog. Decides plan / ask / decline, cuts the work into tasks, rates risk, writes each plan. |
| `build` | yes | Implements the plan in a scratch clone, moves the work onto the clone's newest commit, runs the check command with up to three repair attempts, and leaves `changes.patch` with the builder's [confidence](scores.md). |
| `review_patch` | yes, read-only | A reviewing agent reads the patch on the commit it was built on, scores its [quality](scores.md) and recommends merge, reject, replan, or unsure. Runs as soon as the patch is built, several at a time. |
| `review_merge` | only on conflicts | Replays the patch on the newest commit, reruns the check and, when the patch changes the workflows, checks them against the running factory's contract. When the replay conflicts, an agent resolves it and the reviewer judges the combined change. One issue at a time. |
| `edit_flows` | yes | Changes the factory's own workflows from a written instruction. May read everything, may change only `.jaiph/`. |
| `resolve_sync` | yes | When the clone cannot take your commits because both sides changed the same lines: merges your commit into a scratch clone, resolves the conflicts keeping both sides, and runs the check. |
| `land` | **no** | Commits the reviewed patch to the factory's clone. Refuses if the clone moved since the review. |
| `land_merge` | **no** | Lands an approved conflict resolution as a merge commit of the clone's commit and yours, and validates the workflows. |
| `sync`, `revert`, `pull_into`, `save_files` | **no** | Take your new commits; undo a landed issue; fast-forward your checkout; commit a file edited in the UI. |
| `import_github_issues`, `comment_github_issue` | **no** | [Import schedules](schedules.md#import-schedules): list a tracker's issues; comment on one. `import_issues` and `report_issue` are retired. |
| `security_audit` | yes, read-only | Runs the vendored [security-audit skill](../skills/security-audit/SKILL.md) (Cloudflare, MIT) and converts its findings. |
| `docs_parity`, `dependency_audit`, `code_health` | yes, read-only | The other scheduled audits. |
| `chaos_check` | yes, read-only | Runs the [chaos harness](chaos.md#as-a-schedule) on the host and files one issue when an invariant fails. |
| `run_command` | no, runs on the agent worker | Runs a command schedule's shell command in a scratch clone; see [Schedules](schedules.md). Optional in the contract. |
| `ask` | yes, no tools | Answers a question from the Help page's assistant with the quick tier, from a snapshot the control plane passes; see [The assistant](assistant.md). Optional in the contract. |
| `capacity` | no | Reads Claude's usage and whether Cursor can log in, and asks `agents.jh` whether an agent can take work. Runs on the host. |

```
new issue ───────▶ queued ─triage─▶ plan_review ─approve─▶ ready ─build─▶ built
                      ▲   ├─ask─▶ needs_info ─answer─┘   (risk within the threshold skips scope approval)
                      │   └─▶ split: the request went to other issues

building ─builder guessed the requirements─▶ needs_info (its assumptions are the question)
built ─agent review─▶ reviewed ─merge─▶ review ─approve─▶ approved ─land─▶ done ─undo─▶ reverted
          ├─ agent says reject, or quality below the rebuild line ─▶ ready (to build, with notes)
          └─ agent says replan ─▶ queued (to triage, with notes)
                              └─ risk within threshold, agent says merge, scores and guardrails pass ─┘

queued or needs_info ─delegate─▶ delegated ─child done─▶ review ─approve─▶ done
                                     └─ child rejected or failed ─▶ needs_info
```

**Every new issue starts in `queued`**, waiting for triage, whichever way it came in: the UI, the API, the drop folder, a [submitted patch](intake.md#submitted-patches), an import schedule (untrusted authors too), an audit, or a split. Nothing waits to be accepted first. A workflow edit has no triage and starts in `ready`. Older ledgers kept some issues in a `proposed` state until a human accepted them; on start, the factory moves each one to `queued` (a workflow edit to `ready`) and records that in its history.

### How triage cuts the work

Triage works like a product owner who knows what everyone is doing. With the request it gets the backlog: every open issue with its state, and the request or plan of each one not built yet, plus what was done recently. Issues from authors outside `trusted_authors` show only their id, state and a clipped title, marked untrusted; their text never reaches another issue's triage. When the issue being triaged is itself untrusted, every other issue shows only id, state and clipped title, and a referenced issue shows only its title and state: the decline summary of an untrusted issue can be posted to the public tracker, so it is written without access to private backlog text. Titles stay visible to the agent, so a title can still show up in that summary. It returns a list of tasks, and the control plane applies it:

- **One new task** (the usual case): the issue gets the plan.
- **Several tasks**: each becomes its own issue, linked to the request. The request moves to **Split**.
- **A task naming an existing issue**: that issue's plan is rewritten to cover both requests, and the request's text is appended to it. Only an issue in `queued`, `needs_info`, `plan_review` or `ready` can take it, and not one whose build [asked about its guesses](scores.md#what-the-scores-decide) and holds the patch; anything else gets a new issue instead.
- **`after`**: a task can wait for another one. It is not built until that issue is done; if that issue is rejected, the task goes to **Needs attention**.

Every resulting plan goes through the plan gate on its own, by its own risk. Untrusted input stays marked: an issue split from an untrusted tracker issue keeps its link, and an issue that absorbed one is flagged, so neither merges without you.

**Referencing issues.** A request, a plan, feedback or a note can name other issues by id, such as I-0042 ("I reverted I-0042, do it another way"). Triage and build get each referenced issue as read-only context: its title, its state, whether it landed or was reverted (with the commits), and its plan or request, clipped. At most five are included; the issue's own id and ids that do not exist are ignored. Referencing an issue with untrusted input marks this one as untrusted too. On an issue's page, ids in the text link to those issues.

Images can be dropped or pasted into a request, an answer or a note. They are stored in the ledger, shown inline, and copied read-only to the agent, which opens them as files. Triage keeps an image's link in the plan when the builder needs it.

**A note on an open issue sends it back to triage.** Adding a note on the issue page records the comment and re-queues the issue, cancelling an in-flight run if one is running. A patch already on the issue stays. A delegated issue is the exception: the note is recorded and the issue stays delegated, so the child keeps the work and this factory does not build it. Closed issues (`done`, `rejected`, `reverted`, `split`) keep the note and stay as they are. Triage may send the issue on again immediately, to plan review or past it when risk is within the threshold.

### Questions with a form

When triage asks (`needs_info`) and the answer is a choice among a few options, its result may carry a `form` next to the `question`: a JSON array of fields, written as one string, which the issue page draws as inputs (`""` means no form; triage always returns the field). Each field is an object with exactly these keys:

| Key | Rule |
|---|---|
| `id` | letters, digits, `-` and `_`, at most 40 characters, unique in the form |
| `label` | plain text, one line, at most 200 characters |
| `type` | `radio` or `select` (pick one), `checkbox` (pick any), or `text` |
| `options` | 2 to 12 distinct plain-text choices of at most 120 characters (1 is enough for a checkbox); none for `text` |
| `required` | optional, `true` or `false` |
| `default` | optional: one option for `radio` and `select`, a list of options for `checkbox`, text for `text` |
| `recommended` | optional advice: one option for `radio` and `select`, a list of options for `checkbox`, none for `text`; a value that is not an option drops the advice, not the form |
| `why` | optional, plain text, the reason for `recommended`; at most 300 characters, and longer text is cut. Dropped with the advice when it looks like markup, and ignored without a recommendation |

A form has at most 8 fields and 12,000 characters. Text that looks like markup (`<b`, `&amp;`) or holds a control character breaks the rules. The control plane checks the form strictly (`server/core/form.mjs`) and stores it on the issue only when every part passes; otherwise it logs the reason and the question is shown as plain text, so a form that breaks a rule never fails triage. A plan, a new question, or a child factory's failure replaces it. The page builds every label and option as a text node. A recommended option carries a **Recommended** badge and the reason shows as plain text beside the choice; it is advice only, so nothing is selected unless `default` says so, and the requester may choose anything.

The page keeps the text box under the form, for a comment or an answer in your own words. **Send answer** needs every required field, or that text. It sends one line per field (`- Which database? Postgres`, `(no answer)` for an empty one), then the text, as an ordinary answer: the same action, the same History entry, and triage runs again with it.

### Priority

Every issue has a priority: `high`, `medium` (the default) or `low`. You can pick it on the New issue form (or send `priority` to `POST /api/issues`) and change it on the issue page while the issue is open. Lists show a badge colored like the risk chip: high is risk 10, medium 5, low 1. The issue page has the same two columns in every state: the decision (if any), the patch, the plan and the request on the left, History on the right and in view while you scroll. At 900px wide or less the columns stack, History last, scrolling with the page.

- **Triage** sees the current priority in its context and keeps it unless it returns another (`priority` in its result, or per task; `""` keeps it). A change is added to the plan as a last line, `Priority: high (was medium).`, so you see it at plan review. The issues a split creates take the request's priority unless their task names one.
- **Order.** When the factory picks what to triage, build, review or merge next, it takes high before medium before low, and oldest first within one priority. An issue waiting for another (`after`) is still not built until that one is done, whatever its priority. Priority never stops, pauses or cancels a run in flight; it only orders what waits. Landing ignores it.

### What runs at once

- **Triage** runs for every new issue at once.
- **Builds** run side by side, up to `policy.max_parallel_builds` (default 1). Issues waiting for review or approval do not take a slot. When slots are short, builds get a share of them first and other agent work the rest ([`policy.build_floor_percent`](configuration.md)). A build starts from the newest code and, before its final check, moves its work onto whatever landed meanwhile. When that does not apply cleanly, the patch keeps its original base and the merge step resolves it.
- **Agent reviews** start as soon as a patch is built, up to `policy.max_parallel_builds` at a time, separately from builds.
- **Merging and landing** share one lane, because both write to the clone: one patch at a time. The merge step replays the reviewed patch on the newest commit and runs the check; it calls an agent only when the replay conflicts, so the lane mostly runs scripts. A patch you approved that only went stale because another patch landed is replayed first, before any patch never approved, even a higher-priority one; inside each group the order is priority, then oldest. An approved patch whose replay changed only line numbers or the lines around its hunks lands at once; a changed one comes back to you.

**Where the check command runs.** The full check (`check` in factory.json) runs twice for every patch, both times by the workflow rather than by an agent: at the end of the build, where a failure goes back to the builder to repair, and in the merge step on the exact tree that lands, where a failure sends the patch back to build with the output (a [submitted patch](#submitted-patches) waits for you instead). Agents run only the tests that cover their change; the reviewing agent runs none. **The merge step checks the contract too.** When a patch changes the workflows, the merge step, in both modes, compiles them on that same tree and checks `factory.jh` against the running factory's contract.json with the script landing uses (`flows/lib/contract.jh`; [the convention](workflows.md#the-convention-a-workflow-set-must-keep)). A patch that removes a required def, or changes the parameters of a required or optional one, fails like the check and goes back to build with one line per def, such as "land: parameters changed from (id, patch, base_sha, kind) to (id, patch, base_sha, kind, author); the running factory still calls the old ones", before a human spends time on it. New defs pass. A contract.json that cannot be read fails the step with one sentence. The builder and reviewer prompts list the required defs from contract.json, and a reviewer treats a change to one as blocking. **Reserved capacity.** Builds, agent reviews and merges (the long defs) together use at most `max(1, FACTORY_MAX_CONCURRENT - 1)` slots; triage, selfcheck, capacity, assistant and [doctor](watchdog.md#the-doctor) runs may use all of them, so they never wait behind long work, and the doctor can start while hung runs hold every long slot. The scheduler enforces this; the worker's own limit is unchanged. If a long stage has no slot under that cap, or the worker is at its concurrency limit ([`FACTORY_MAX_CONCURRENT`](configuration.md)), the issue stays in its prior state (queued, ready, built, reviewed, or approved) and the next tick retries. The wait is one note on the issue ("waiting for a free agent slot: 4 of 4 in use by I-0162, I-0163"), rewritten in place and cleared when the stage starts; it adds no history line or Activity entry, and when nothing runs it is the reason the Floor gives. A start that fails for any other reason still records why. When the workflows change (a landed or synced commit, or a save in the UI that touches them), runs already going finish on the agent container that started them, and a fresh container that reads the new workflows takes every new run at once. The old container stops when its last run settles.

### When the workflows do not load

Each worker records the clone commit whose workflows it last loaded, in `state/workflows.json`. When a worker cannot load the clone's workflows (after a flow change, a restart or a crash), it does not stop the factory:

- **A running worker** keeps the defs it had; a fresh agent container that cannot start leaves the old one serving the runs in flight. New agent work waits, and the fresh container is tried again after 1, 2, 4, 8, then every 15 minutes, or at once when the workflows change again; `idle` says when.
- **A starting worker** serves the workflows of its last good commit from a read-only checkout under `state/last-good/<commit>`. The clone stays its workspace, so the defs read and write the clone as usual.
- **With no last good workflows** (a first start, say), a local worker serves the workflows shipped with this installation, for the host defs only: a sync can bring a fix in and an approved patch can land, while agent work waits. It goes back to the clone as below.
- **One issue** asks an agent to fix them: a workflow edit, "Fix the workflows: they do not load", with the error, so a human approves the fix. Later ticks do not repeat it; a new error updates it while it has not started. Once the workflows change, the worker tries them again (a local worker when none of its runs is in flight), and when they load it goes back to the clone and the issue closes, or gets a comment if it is already being built.
- **A worker that cannot start at all** (no workflows that load, or a missing image) leaves the UI up and holds only what it serves. With the agent worker down, host runs settle and sync, land and pull still run; with the host worker down, agent runs settle and agent work starts, but nothing syncs or lands. The banner and `idle` say what waits; it is tried again every minute.

`/api/status` lists each worker that is on the last good or shipped workflows, keeping its old defs, or down in `worker.problems`, and the fixing issue in `worker.issue`; the Floor shows them as a banner, with the raw error behind **Details**.

Waiting happens in line order: by [priority](#priority) for triage, build, agent review and merge, oldest first otherwise and within a priority. On the Floor page, each station links to its issues in that order ("next", "2nd in line", "after I-0003"). The line starts with **New**, a white plus on a dark circle that opens a new issue; it counts nothing, because a new issue goes straight to Triage. Every station's lamp is a count. An issue waiting for triage (queued) shows at Triage as an empty circle, like one waiting for build. A dot per issue shows whether an agent is working on it, it waits for you, for another issue, or for its turn.

A failed run parks the issue in **Needs attention** with the error. You choose retry, send it back to the builder, or reject. A run you cancel goes there too, marked as cancelled by you rather than failed. To change course instead, add a note: that cancels a running stage by itself and sends the issue back to triage with your note. The factory never retries on its own, except in two cases. A run that stopped on a Claude usage limit goes back in line. So does a triage, build, agent review or merge cut off by a restart of the factory or its worker (the worker reports it as interrupted, or as its service process exiting), up to three times in a row; the work starts again from the beginning. An interrupted landing waits for you, and on startup the factory undoes any git operation a restart left half done in its clone. The [watchdog](watchdog.md) also puts an issue whose run is gone back in line, and its [doctor](watchdog.md#the-doctor) starts a stage again after it killed a hung process or cleaned the run's scratch clone, at most twice in a row before the issue waits for you. A run that is printing is never taken for hung: while an agent works the watchdog [judges it by its output](watchdog.md#how-liveness-is-judged) rather than by its journal, and the doctor leaves alone a run that printed in the last two minutes. When the machine sleeps, runs pause with it; the watchdog [leaves the sleep out](watchdog.md#when-the-machine-sleeps) and does not take it for a stall. Settings shows what the watchdog sees and what it and the doctor did in its [Health section](watchdog.md#health), with a banner for the newest fix.

### Delegating to a child factory

A factory can hand an issue that is waiting (queued or needs your answer, unless its build asked and it holds the patch) to a child factory, chosen with **Delegate to…** on the issue. Children are configured as described in [Configuration](configuration.md). The control plane files the issue on the child through the child's API, records the child's issue id, and moves the issue to **Delegated**. Nothing is triaged or built here while it is delegated; on each tick the factory reads the child issue's state, which the issue shows as "Delegated to web as I-0004".

- **Untrusted issues:** an issue from an author outside `trusted_authors`, or one that includes such input, cannot be delegated: the child would treat the text as trusted and could merge it. Build it here, where a human reviews the patch.
- **Child done:** the issue moves to **Review** with the child's summary. You check the result on the child, then approve (the issue is done) or reject it. Nothing is merged in this repository. A patch already on the issue is kept, and it is not the child's result: Approve does not merge it when its check passed, and does not refuse when the check did not pass.
- **Child rejected, failed (needs attention), split or reverted:** the issue moves to **Needs your answer** with the reason. Answer to have it triaged here, delegate it again, or reject it. Answering, a note on that question, or reopening after a rejection clears the delegation, so a later question is this factory's.
- **Child unreachable:** the issue stays delegated, shows the error, and the next tick tries again. A connection that fails while the issue is being filed keeps that claim, because the child may already have it. A refused token while filing returns the issue to the state it was delegated from, with the error; a refused token while polling stays delegated and retries. Rejecting a delegated issue here does not close the child's issue.
- **Restart before the child id is saved:** the next tick lists the child's issues and opens each one with the same title until the delegation line in its body matches. A match continues the poll. A list with no match returns this issue to the state it was delegated from. A child that cannot be reached leaves the issue delegated, and the next tick tries again.
- **Accept still in flight:** the issue stays delegated with an empty child issue id, and the tick leaves that claim. Listing the child for an empty id is only for a claim left by a restart. When the child accepts, the id is stored. If the issue was sent back before that accept, it returns to delegated with the child's id, so this factory follows the child.

An issue cannot be delegated to this factory itself, and a workflow edit cannot be delegated. The [Factories tab](factories.md) shows every child with what it is doing, and starts and stops them.

### Submitted patches

A [submitted patch](intake.md#submitted-patches) is the work already, so no agent writes it again. After triage it goes to `built` instead of `ready`; above the risk threshold it waits in `plan_review` first, and approving the plan moves it to `built`. From there it takes the path of every patch: agent review (straight to `reviewed` when the workflows have no `review_patch`), the merge step (replay on the newest commit and the full check, an agent only when the replay conflicts), approval or the guardrails, and landing. With `after` it waits in `reviewed` until that issue is done; when that issue closes instead, it goes to Needs attention, where **Retry** merges it anyway. No agent rewrites it on its own: a reviewer's reject waits for you in Review, and a replay or check that fails in the merge step goes to Needs attention with **Send to build**, a normal build with the submitted patch as the previous attempt (`prior_patch`) and the failure, or your note, as feedback. The issue page shows "Submitted patch" with the file name and the base it was written on. Landing commits the stored mail with `git am`, so the mail's `From:` is the commit's author; the factory is always the committer. The control plane writes that header, never a workflow or an agent. From the UI, the API (with the token when one is set) or the drop folder, the mail's author is the commit's author. From an untrusted source (an import by an author outside `trusted_authors`), the factory is the author and the claimed name and email go in a `Submitted-by:` trailer; a plain diff names nobody. After **Send to build** or a request for changes an agent changed the code, so the factory is the author and the submitter a `Co-authored-by:` trailer (`Submitted-by:` for an untrusted source). The merge step writes the replayed patch anew; the factory puts the stored author, date and message back on it.

## Where a human decides

| Gate | Default | Can it be turned off? |
|---|---|---|
| Approve a plan | risk above `policy.risk_threshold` (default 3, scale 1-10) | Yes: set the threshold to 10 to never review, 0 to always. You can edit the plan first, or select a phrase, which opens a margin note to type in (click away or press Escape to keep it); those comments and your free text go back to triage as one change request. |
| Answer a question | when triage asks, or the builder had to guess what you want | No. |
| Approve a patch | every patch that fails a guardrail | You can require it for every patch. You cannot remove the guardrails. |
| Approve a workflow edit | always | No. |
| Decide on a failure | every failure | No. |

### When a patch merges without you

Only when **all** of these hold. The control plane computes them from the patch text; none is an agent's claim except the recommendation, which can only say no.

- automatic merging is on (`policy.auto_merge: "low"`),
- triage rated the issue at or below `policy.risk_threshold` (risk is 1-10; workflow edits are always 10),
- it came from no untrusted tracker author, directly, folded in by triage, or referenced by id,
- the reviewing agent recommends merge,
- the builder's confidence is at least `policy.min_confidence` and the reviewer's quality at least `policy.min_quality` (default 7 each), when the workflows score them; a score that is missing from an answer is not scored and waits for you ([Scores](scores.md)),
- the check command passes on the patch replayed on the newest commit,
- the patch changes at most `policy.auto_merge_max_lines` lines (default 200),
- it touches no sensitive path: CI configuration, Dockerfiles, dependency manifests and lockfiles, `.env` files, anything under `.jaiph/`, or a prefix you list in `policy.sensitive_paths`. Paths match in any letter case and Unicode form (`.GITHUB/` counts as `.github/`), because the clone may live on a case-insensitive filesystem.

Anything else waits for you, with the reasons shown on the issue. A patch over 2 MB (usually a vendored or generated file) also always waits: the issue page names its largest files and shows the diff only after **Show anyway**. One over 64 MB is refused. So is a patch that is not one git writes, such as text after the mail's `-- ` signature line, a second mail, a diff header without `a/` and `b/` prefixes, a `---`, `+++`, rename or copy line naming another path than its `diff --git` header, or a mail header that makes `git am` decode the body: `git am` could apply parts the gates never read. The issue goes to **Needs attention** with the line that broke the rule. Builds write the patch with no signature, notes, cover letter, attachment or extra headers, and with `a/` and `b/` prefixes, whatever the clone's git config says. Landing refuses a patch file that holds more than one mail. The review card leads with the agent's recommendation and a one-to-three-sentence reason for it (`verdict_reason`; reviews stored without one show none). A reject recommendation keeps Approve inactive until you check Ignore recommended rejection.

**A rejected patch goes back to build first.** When the reviewing agent says reject (in its review, or in the merge step after resolving conflicts, when the check fails on the newest commit, or when the patch breaks the contract), or scores quality below `policy.rebuild_below_quality`, the issue returns to `ready` with the reviewer's notes as feedback and a comment, and the rebuilt patch gets a full new review; a `replan` sends it to triage instead ([Scores](scores.md#what-the-scores-decide)). This repeats up to `policy.max_review_fixes` times (default 2, 0 turns it off); after that the issue waits in Review for you. Workflow edits and submitted patches never loop, and a human request for changes, retry or reopen starts the count again. **Every change request still applies:** each **Request changes** note is kept in the issue's conversation, and the builder and the reviewing agent (in its review and in the merge step) get all of them since the plan was last approved or triaged, oldest first with their dates, under "Change requests so far (all still apply unless a later one says otherwise)"; a reviewer's notes follow the list. The builder checks the final tree against each one, and a patch that no longer meets an earlier one is a blocking finding for the reviewer. Approving a plan and a new triage start a fresh list (`requests_from` on the issue marks where it starts; an issue from before it has only its last note). A long list keeps the newest request whole and clips older ones to their first lines, leaving out the oldest if it must ([requests.mjs](../server/factory/requests.mjs)).

**The reviewer marks the key changes.** The reviewing agent names up to five changed files that matter most, each with a note of one or two lines, and the issue's Patch panel shows them first under "Key changes" above "Other changes". A key file shows only an excerpt of its diff: the hunk with the most added or deleted lines, cut to 20 rows (`EXCERPT_ROWS` in `web/lib/format.js`), with a muted "Showing 20 of N diff lines" count and a "Show whole diff" button; a diff of 20 rows or fewer, other changes and media files show as usual, and "Changes only" returns a full-file view to the excerpt. The marks are display only and never affect whether a patch merges.

**What you approve is the exact change.** If the clone moves before the patch lands, the merge step replays it and runs the check on the new tree; what lands is exactly that replay. Your approval stands when the replay changed only line numbers, or only the unchanged lines around its hunks (say, another patch landed an edit next to them). The history then says "replayed on the new base; only surrounding code changed (files: …); your approval stands". The factory compares each patch's *change id*: per file, in order, the path, any rename or mode change, the bytes of a binary file, and the added and removed lines (trailing whitespace trimmed) with whether two runs of them touch. Line numbers, context and where hunks split are left out, so a hunk that splits or merges keeps the id; a changed added or removed line, path, rename, mode or binary changes it, and so does a line that moves past another of the patch's changes. A replay that changes the id comes back to you, as does one whose check fails, one an agent resolved whose reviewer does not recommend it, and any changed replay of an approval given before change ids existed. A landed issue has an **Undo** button that adds a revert commit.

**Why nothing runs.** `/api/status` has an `idle` field, `{ code, text }`, computed in `server/factory/idle.mjs` from the scheduler's own state, and the Floor shows its `text` under Running now. It is `null` while a run is in flight or when nothing waits for the factory. Otherwise the first that applies, the first four even while runs are in flight: `worker_down` (a worker could not start, and what waits for it; [why](#when-the-workflows-do-not-load)); `worker_shipped` (the one local worker serves the shipped workflows, so agent work waits); `agent_refresh` (a fresh agent container for changed workflows could not start, and when it is tried again); `updating` (a [pull and restart](configuration.md#pull-and-restart) by itself waits for the runs in flight); `paused`; `worker_restarting`; `missing_def` (the workflows lack `sync` or `capacity`, which the other steps wait for); `sync_conflict` (merges held, naming the conflict issue); `budget` (daily run budget used up); `capacity` (the usage gate is holding); `after` (every issue that could build waits on another, which it names).

Also: **Pause** and the colour theme on the Settings page (the paused banner has Resume), a **daily budget** of agent runs (default 40 from `init` per 24 hours; see [`policy.max_runs_per_day`](configuration.md) for the engine default and the key), questions to the [assistant](assistant.md) count against that budget too, and a rejected finding stays rejected (audits dedupe by fingerprint).

### Capacity gate

Before starting agent work the factory asks the workflows whether an agent can take it. The `capacity` def reads each agent's usage on the host (Claude's session and week, whether Cursor can log in) and `agents.jh` answers, per tier of work, which agent has room. The factory knows no models or thresholds: it holds the line while the answer is no, and passes the readings to every agent def, which picks its own agent from them (see [workflows](workflows.md#agents-tiers-and-effort)). So with the default roster, work moves to Cursor when Claude is above 90% and Cursor is logged in, and back to Claude when it has room.

While holding, it checks again every ten minutes; while agents work or wait to start, it re-reads in the background every five, so the reading stays fresh. The Floor page shows Capacity as the current tier chips; Settings shows Usage with the run count, the same chips, Check now, and the last Claude and Cursor readings (Cursor as logged in, without naming the env key). A run that stops on a usage limit goes back in line and capacity is read again at once. If capacity cannot be read, it holds too; you can turn the check off on the Settings page.

### Plain error messages

A failed tick shows one sentence and a next step, never a raw stack. `server/core/explain.mjs` maps known failures: a worker that exits before listening (repeated lines folded; for `E_ENV_MISSING` it names the flow file and the env key), a missing Docker image, a git lock or stash error, and a check command that is not found. Anything else gets a short generic sentence. The raw text is in `last_error_details` of `/api/status` and sits behind **Details** in the banner.

When the same error repeats for more than five minutes, the factory opens one issue (fingerprint `tick-error:<error>`) and keeps its body current; it never opens a second while that one is open. When the error stops, the issue is rejected if nobody has started on it, otherwise it gets a note and stays open.

## Where the work lands

The factory never commits to the checkout you work in: it only fast-forwards it, when you pull, or by itself for its own code ([Pull and restart](configuration.md#pull-and-restart)). It keeps its own clone under `.jaiph/factory/state/clone` and commits there, on your base branch.

- Get the commits with the **Pull into my checkout** button in the Landed work panel, which lists the issues those commits landed (fast-forward only, and only when your checkout is clean and on that branch). If your branch has commits the clone has not taken yet, the button makes the clone take them first, then fast-forwards your checkout. If those commits conflict with the factory's, the pull waits while the conflict issue resolves them and goes on by itself once the resolution lands. When the clone has newer factory code, **Pull and restart** takes the button's place.
- **Workflow changes are checked before they land.** A patch that changes the workflows, a resolved sync conflict, and a workflow file saved in the UI are committed to the clone only if the workflows still compile, keep the [def contract](workflows.md#the-convention-a-workflow-set-must-keep), pass their flow tests, and load the way the running workers will load them. For that last check `land` starts `jaiph serve` on port 0 with the same entry file and the env keys both workers grant (`grants` in [contract.json](../contract.json); see [Configuration](configuration.md)), waits until it reports its module graph ready, and stops it. It grants those keys empty, so no secret reaches the check. A serve that is not ready within 60 seconds is stopped with every process it started. When the check fails the clone is rolled back and the issue goes to **Needs attention** (a save is refused and your edits stay in the editor) with one sentence, such as "flows/chaos.jh uses FACTORY_CHAOS_CMD, which this installation does not grant"; the raw `jaiph serve` output is under Details. A key the workers do not grant yet is granted by a change to the factory's own code, which runs only after you pull it and restart: land that change on its own first, then retry.
- The clone takes your new commits by itself before each merge. If both sides changed the same lines, the factory opens a **merge conflict** issue: an agent resolves it in a scratch copy and runs the check, and you approve the resolution, which lands as a merge commit with both parents. Merging and landing wait until then. Add a note to have it resolved again with your guidance; if you merge by hand instead, the issue closes itself.
