# The pipeline and its gates

**Summary.** An issue moves along one line of stages: Triage, Plan, Build, Review, then Integrate, the merge queue, to Done; Closed stands apart. Shipping is the Ready to ship panel on the Floor, not a station. Review reads the builder's patch; Integrate replays approved patches on the newest code, runs the full tests once and lands them in the factory's clone. Each stage is one Jaiph def and one run, the product of a build is a git patch, and a human decides wherever a guardrail does not pass. This page is the owner of the stages, the states, their names, and the rules for landing without a human.
```
                           you
                            │  approve plan · approve patch · undo
                            ▼
┌───────────────── control plane ─────────────────┐       ┌──────────── agent worker ────────────┐
│ intake + ledger  cron clock   web UI + API      │ HTTP  │ jaiph serve .jaiph/factory/flows     │
│ state machine, gates, guardrails                │──────▶│ triage · build · review · rewire     │
│ reads every patch as data                       │       │ integrate · sync · undo · audits     │
└───────────────┬─────────────────────────────────┘       │ repository: read-only   output: patch│
                │ HTTP                                    └──────────────────────────────────────┘
                ▼
        ┌──────── host worker ────────┐
        │ validate · save_files       │   scripts only, no agent, no key
        │ ship                        │   ship pulls into your checkout
        │ capacity                    │   reads agent usage with your stored logins
        └─────────────────────────────┘
```

Ship runs the repository's ship flow, which by default pulls the shipped commit into your checkout; a repository replaces or extends its steps. Nothing in the engine restarts the factory. For this factory's own repository the [example ship flow](workflows.md#shipping) pulls and then restarts; the new process shows "restarted after ship to <commit>" in Activity ([where the work lands](checking-and-landing.md#where-the-work-lands)).

**One run per unit of work.** Each stage is one exported def in `.jaiph/factory/flows/factory.jh`, which calls `main` in that stage's file ([the workflow contract](contract.md)), called over [`jaiph serve`](https://jaiph.org/how-to/serve). A def takes strings and returns one JSON object whose first field is `status`, and the factory branches on that status alone; a result without a valid status is a failed run that waits in **Needs attention** with what came back. Agent steps answer through Jaiph's typed `prompt … returns "{…}"`, so Jaiph checks each answer's shape: an answer that does not match fails the run, naming the field, and the issue goes to **Needs attention** saying so (Retry runs it again). A def knows nothing about issue states or schedules, so each one also works by hand with `jaiph run` or as an MCP tool. The factory's own code can expect a def the clone's workflows do not have yet, so before calling one it checks the defs the workers serve (`needsDef` in `server/factory/stages.mjs`). A missing def is never a tick error: a stage waits on its issue with one note ("waiting for the workflows to have the build def, …") and adds no history, anything else that needs it is skipped while the rest of the tick goes on, and `missing_defs` in `/api/status` and a banner name it in one sentence. All of it resumes once the defs are read again after the workflows change.

| Def | Agent? | What it does |
|---|---|---|
| `triage` | yes, read-only | Reads the request against the backlog. Answers `planned`, `split`, `needs_info` or `declined`, cuts the work into tasks, rates risk, writes each plan. |
| `build` | yes | Implements the plan in a scratch clone, moves the work onto the clone's newest commit, runs the tests that change can affect (none when that selection is not trusted; the full check runs in Integrate) with up to three repair attempts, and leaves `changes.patch` with the builder's [confidence](scores.md). Answers `built`; `needs_info` when only the requester can answer what it needs (the question goes to you); `failed` when it cannot build the plan (Needs attention, with its reason). |
| `review` | yes, read-only | A reviewing agent reads the builder's patch on the commit it was built on, right after the build and several at a time, with the builder's test outcome (`tests`). It scores the patch's [quality](scores.md) and answers `approve`, `reject` or `unsure`. Its status, reason, notes and scores are what the gates and a human review see. |
| `integrate` | only on conflicts | The merge queue. Replays a batch of approved patches onto the newest commit, resolves a conflict with an agent, runs the full tests and the contract check once on the combined tree, bisects a failing batch, and lands each passing patch as one commit ([Checking and landing](checking-and-landing.md#checking-and-landing)). |
| `rewire` | yes | Changes the factory's own workflows from a written instruction. May read everything, may change only `.jaiph/`. Answers as build; the answer to its question goes to its next attempt, not to triage. |
| `sync` | only on conflicts | Takes your new commits with linear history: fast-forwards the clone, or rebases its unshipped commits onto your commit with an agent's `recover` on a conflict ([Taking your commits](checking-and-landing.md#taking-your-commits)). |
| `undo` | only on conflicts | Undoes a landed issue: drops an unshipped commit, or returns the inverse patch of a shipped one, which the factory files as an "Undo I-0042" issue ([Undo](checking-and-landing.md#undo)). |
| `validate_landed` | **no** | Internal: after Integrate, a sync or an undo moved the clone to commits that change the workflows, validates them on the host and rolls the clone back when they would not load. |
| `ship`, `save_files` | **no** | Run Ship (required; it returns `shipped`, `refused` or `failed`); commit a file edited in the UI. |
| `import_github_issues` | **no**, on the host worker | Customization, not contract: [the GitHub import](schedules.md#the-github-import-and-write-back) files a tracker's issues through the API and writes their outcomes back. |
| `import_gitlab_issues` | **no**, on the host worker | Customization, not contract: [the GitLab import](schedules.md#the-gitlab-import-and-write-back) does the same for GitLab. |
| `security_audit` | yes, read-only | Customization: runs the vendored [security-audit skill](../skills/security-audit/SKILL.md) (Cloudflare, MIT) and converts its findings. |
| `docs_parity`, `dependency_audit`, `code_health`, `improvement_audit`, `chaos_check` | yes, read-only | Customization: the other example audits; `improvement_audit` mines run journals ([schedules](schedules.md#the-improvement-audit)); `chaos_check` runs the [chaos harness](chaos.md#as-a-schedule) on the host and files one issue when an invariant fails. |
| `ask` | yes, no tools | Answers a question from the Help page's assistant with the quick tier, from a snapshot the control plane passes; see [The assistant](assistant.md). Optional in the contract. |
| `doctor` (Dr. Watson) | yes, no tools | Diagnoses a hung run from the facts a script gathers and names one fix; see [Dr. Watson](watchdog.md#the-doctor). Optional in the contract. |
| `capacity` | no | Reads Claude's usage and whether Cursor can log in, and asks `lib/agents.jh` whether an agent can take work. Runs on the host. |

**Where the check command runs.** Build never runs the full check. Its verify and each repair run the tests the change can affect, or nothing, with one log line saying why, when that selection is not trusted. Integrate runs the full check once, on the tree that lands, and nothing lands without it. The selection rules are in [Capacity](capacity.md#what-runs-at-once).

```
new issue ───────▶ queued ─triage─▶ plan_review ─approve─▶ ready ─build─▶ built
                      ▲   ├─needs_info─▶ needs_info ─answer─┘   (risk within the threshold skips scope approval)
                      │   ├─split─▶ split: the request went to other issues
                      │   └─declined─▶ rejected

building ─needs_info, or the builder guessed the requirements─▶ needs_info (the question, or its assumptions)
building ─failed─▶ attention (the builder's reason)
built ─agent review─▶ review ─approve─▶ approved ─integrate─▶ done ─undo─▶ reverted (shown as Undone)
       ├─ reject, or quality below the rebuild line ─▶ ready (to build, with notes)
       ├─ unsure ─▶ review (waits for you)
       └─ risk within threshold, approve, scores and guardrails pass ─▶ approved
approved ─integrate─▶ ├─ the tests fail, or its conflict cannot be resolved ─▶ ready (to build, with the output)
                      ├─ resolving its conflict changed its own lines ─▶ built (reviewed again)
                      └─ not landed this round ─▶ approved

queued or needs_info ─delegate─▶ delegated ─child done─▶ review ─approve─▶ done
                                     └─ child rejected or failed ─▶ needs_info
```

**Order.** Build, then Review (an agent first, then a person when the gates ask), then Integrate. The agent review reads the builder's patch while it is fresh, without waiting for any replay. Approve with the gates satisfied, or a person's approve, makes the patch approved: it waits for Integrate. Integrate takes approved patches in landing order as one batch, replays them on the newest code, tests the combined tree once and lands the ones that pass ([Checking and landing](checking-and-landing.md#checking-and-landing)). A patch that fails there goes back to Build; one whose conflict resolution changed its own lines goes back to the agent review. The slot rotation is triage, build, agent review, Integrate, agent schedules; Integrate takes a slot because recover may call an agent. Stored state ids are kept: `built` waits for the agent review, `approved` waits for Integrate, and `merging` is Integrate running. A ledger from an older factory is migrated once on start: an issue that waited for the old check goes to the agent review on its patch.

### The line on the Floor

The Floor shows eight stations, in this order: New, Triage, Plan, Build, Review, Integrate, Done and Closed. The rule joins New to Done; Closed stands apart, with no line to it. There is no station for approving, checking, landing or shipping: approving a plan happens in Plan, approving a patch in Review, Integrate replays, resolves, runs the full tests once and lands, and shipping is the Ready to ship panel. Each stored state is at exactly one station (`STATE` in `web/lib/format.js`):

| Station | Stored states, as the UI names them |
|---|---|
| New | none: the plus opens a new issue, which goes straight to Triage |
| Triage | `queued` (Queued), `triaging` (Triaging), `needs_info` (Needs your answer) |
| Plan | `plan_review` (Plan to approve) |
| Build | `ready` (Ready to build), `building` (Building), `delegated` (Delegated) |
| Review | `built` (Waiting for agent review), `reviewing` (Agent review), `review` (Changes to review). You approve a patch here. |
| Integrate | `approved` (Approved, waiting for Integrate), `merging` (Integrating), and `landing` (Integrating) while a resolved sync lands |
| Done | `done` (Done), from the last 7 days |
| Closed | `rejected` (Rejected), `reverted` (Undone), `split` (Split), from the last 7 days |

`attention` (Needs attention) has no station of its own: the line shows it at the station it failed from. A run's tag in Running now and on the issue page is the stage its def belongs to, in lower case: `triage`, `build`, `review`, `integrate`. An older ledger's `reviewed` shows at Review.

**Every new issue starts in `queued`**, waiting for triage, whichever way it came in: the UI, the API, the drop folder, a [submitted patch](intake.md#submitted-patches), an import (untrusted authors too), an audit, or a split. Nothing waits to be accepted first. A workflow edit has no triage and starts in `ready`. Older ledgers kept some issues in a `proposed` state until a human accepted them; on start, the factory moves each one to `queued` (a workflow edit to `ready`) and records that in its history.

### How triage cuts the work

Triage works like a product owner who knows what everyone is doing. With the request it gets the backlog: every open issue with its state, and the request or plan of each one not built yet, plus what was done recently, and the chain of parts assigned to child factories, in order. Issues from authors outside `trusted_authors` show only their id, state and a clipped title, marked untrusted; their text never reaches another issue's triage. When the issue being triaged is itself untrusted, every other issue shows only id, state and clipped title, and a referenced issue shows only its title and state: the decline summary of an untrusted issue can be posted to the public tracker, so it is written without access to private backlog text. Titles stay visible to the agent, so a title can still show up in that summary. It answers `planned` with one new task, or `split` with several tasks or one folded into an existing issue (the flow sets the status from the task list it got), and the control plane applies it:

- **One new task** (the usual case): the issue gets the plan.
- **Several tasks**: each becomes its own issue, linked to the request. The request moves to **Split**.
- **A task naming an existing issue**: that issue's plan is rewritten to cover both requests, and the request's text is appended to it. Only an issue in `queued`, `needs_info`, `plan_review` or `ready` can take it, and not one whose build [asked about its guesses](scores.md#what-the-scores-decide) and holds the patch; anything else gets a new issue instead.
- **`after`**: a task can wait for another one. It is not built until that issue is done. When that issue closes without landing, every open issue waiting for it, directly or down the chain, is dealt with at once: on a reject you choose for each in a dialog ([Where a human decides](gates.md#where-a-human-decides)); a decline or split at triage, or an **Undo**, sends each back to triage by itself, with its `after` cleared, any run in flight cancelled, and the reason ("I-0152, which this issue waited for, was reverted") in its history and in Activity. A dependent that is landing is left to finish, and a delegated one stays with its child, with the note. A dependency that closes some other way sends the task to **Needs attention**. A part for a child factory is not built here; it is delegated once the part it waits for has landed in that child ([Delegating to a child factory](#delegating-to-a-child-factory)).

Every resulting plan goes through the plan gate on its own, by its own risk. Untrusted input stays marked: an issue split from an untrusted tracker issue keeps its link, and an issue that absorbed one is flagged, so neither lands without you. An audit finding is carried the same way.

Each field triage sets is stored as its own history row. The Floor and the issue's History show that settle as one row (Ready to build, Plan to approve, Needs your answer, Split, or Rejected) with the values it set. The question, the decline note and the split note stay messages of their own. A later change, or one by someone else, stays its own row.

**Referencing issues.** A request, a plan, feedback or a note can name other issues by id, such as I-0042 ("I reverted I-0042, do it another way"). Triage and build get each referenced issue as read-only context: its title, its state, whether it landed or was reverted (with the commits), and its plan or request, clipped. At most five are included; the issue's own id and ids that do not exist are ignored. Referencing an issue with untrusted input marks this one as untrusted too, and referencing an audit finding marks this one as audited. On an issue's page, ids in the text link to those issues.

Images can be dropped or pasted into a request, an answer or a note. They are stored in the ledger, shown inline, and copied read-only to the agent, which opens them as files. Triage keeps an image's link in the plan when the builder needs it.

**A note on an open issue sends it back to triage.** Adding a note on the issue page records the comment and re-queues the issue, cancelling an in-flight run, or treating a run that already finished as cancelled. The note is kept even if the issue just moved (triaging to ready); a request for changes or a rejection that cannot apply to the new state answers 409 with the reason. A patch already on the issue stays. A delegated issue is the exception: the note is recorded and the issue stays delegated, so the child keeps the work and this factory does not build it. Closed issues (`done`, `rejected`, `reverted`, `split`) show no note box and refuse a note with a 409, so landed work is never silently reopened. Including when the run settles during cancel, they keep the note and stay as they are. Triage may send the issue on again immediately, to plan review or past it when risk is within the threshold.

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

Every issue has a priority: `very high`, `high`, `medium` (the default), `low` or `lowest`. You can pick it on the New issue form (or send `priority` to `POST /api/issues`) and change it on the issue page while the issue is open. Lists and History show a badge on the same colour scale as the risk chip (the plain chip at the low end, stronger text and border through the middle, then the status red at the top): lowest is risk 1, low 3, medium 5, high 8, very high 10. The issue page has the same two columns in every state: the decision (if any), the patch, the plan and the request on the left, all the same width, History on the right and in view while you scroll. History stays oldest first; when there are more than three events the latest three stay open and the earlier ones open on click. At 900px wide or less the columns stack, History last, scrolling with the page. Optional suggested risk (1-10) sits beside priority on the form (`suggested_risk` on `POST /api/issues`; omitted or `null` when unset); the issue page shows it only when set, on that scale, labelled as the suggestion. Triage sees it as the requester's untrusted hint; its own `risk` is the only value used for the threshold, auto-merge and plan review, and the suggestion never lowers that rating.

- **Triage** sees the current priority in its context and keeps it unless it returns another (`priority` in its result, or per task; `""` keeps it). A change is added to the plan as a last line, `Priority: high (was medium).`, and to History with who changed it. Triage rarely needs `lowest` or `very high`, so you see it at plan review. The issues a split creates take the request's priority unless their task names one.
- **Order.** When the factory picks what to triage, build, review or merge next, it takes very high, high, medium, low, then lowest, then stage in turn, then oldest ([What runs at once](capacity.md#what-runs-at-once)). An issue waiting for another (`after`) is still not built until that one is done, whatever its priority. Priority never stops, pauses or cancels a run in flight; it only orders what waits. Landing ignores it. A sync-conflict issue starts before this order while one is pending, and the order is unchanged when none is.

### When the workflows do not load

Each worker records the clone commit whose workflows it last loaded, in `state/workflows.json`. When a worker cannot load the clone's workflows (after a flow change, a restart or a crash), it does not stop the factory:

- **A running worker** keeps the defs it had; a fresh agent container that cannot start leaves the old one serving the runs in flight. New agent work waits, and the fresh container is tried again after 1, 2, 4, 8, then every 15 minutes, or at once when the workflows change again; `idle` says when.
- **A starting worker** serves the workflows of its last good commit from a read-only checkout under `state/last-good/<commit>`. The clone stays its workspace, so the defs read and write the clone as usual.
- **With no last good workflows** (a first start, say), a local worker serves the workflows shipped with this installation, for the host defs only: a sync can bring a fix in, while agent work and Integrate wait. It goes back to the clone as below.
- **One issue** asks an agent to fix them: a workflow edit, "Fix the workflows: they do not load", with the error, so a human approves the fix. Later ticks do not repeat it; a new error updates it while it has not started. Once the workflows change, the worker tries them again (a local worker when none of its runs is in flight), and when they load it goes back to the clone and the issue closes, or gets a comment if it is already being built.
- **A worker that cannot start at all** (no workflows that load, or a missing image) leaves the UI up and holds only what it serves. With the agent worker down, host runs settle and sync and pull still run, but nothing integrates; with the host worker down, agent runs settle and agent work starts, but nothing syncs or lands. The banner and `idle` say what waits; it is tried again every minute, and a [remote agent worker](isolation.md#a-remote-agent-worker-over-ssh-experimental) after 5 s growing to a minute.

`/api/status` lists each worker that is on the last good or shipped workflows, keeping its old defs, or down in `worker.problems`, and the fixing issue in `worker.issue`; the Floor shows them as a banner, with the raw error behind **Details**.

A failed run parks the issue in **Needs attention** with the error. The Floor shows it on the line at the station it failed from. You choose retry, send it back to the builder, or reject. A run you cancel goes there too, marked as cancelled by you rather than failed. To change course instead, add a note: that cancels a running stage by itself and sends the issue back to triage with your note. The factory never retries on its own, except in two cases. A run that stopped on a Claude usage limit goes back in line. So does a triage, build, agent review or Integrate cut off by a restart of the factory or its worker (the worker reports it as interrupted, or as its service process exiting, or the run ends terminated by SIGINT or SIGTERM while the factory itself is stopping or restarting; a restart leaves a marker so the next start knows), up to three times in a row; the work starts again from the beginning. Dr. Watson's `restart_worker` does not cut off other runs: new work moves to a fresh agent container and runs already going finish on the old one, which stops once they settle; only a worker that no longer answers is restarted. An interrupted validation of landed workflows waits for you, and on startup the factory undoes any git operation a restart left half done in its clone. The [watchdog](watchdog.md) also puts an issue whose run is gone back in line, and its [Dr. Watson](watchdog.md#the-doctor) starts a stage again after it killed a hung process, cleaned the run's scratch clone, or cancelled the run to [restart its worker](watchdog.md#the-doctor), at most twice in a row before the issue waits for you. A run that is printing is never taken for hung: while an agent works the watchdog [judges it by its output](watchdog.md#how-liveness-is-judged) rather than by its journal, and Dr. Watson leaves alone a run that printed in the last two minutes. When the machine sleeps, runs pause with it; the watchdog [leaves the sleep out](watchdog.md#when-the-machine-sleeps) and does not take it for a stall. Settings shows what the watchdog sees and what it and Dr. Watson did in its [Health section](watchdog.md#health), with a banner for the newest fix.

### Delegating to a child factory (experimental)

A factory can hand an issue that is waiting (queued or needs your answer, unless its build asked and it holds the patch) to a child factory, chosen with **Delegate to…** on the issue. Children are configured as described in [Configuration](configuration.md). The control plane files the issue on the child through the child's API, records the child's issue id, and moves the issue to **Delegated**. Nothing is triaged or built here while it is delegated; on each tick the factory reads the child issue's state, which the issue shows as "Delegated to web as I-0004".

- **Untrusted issues:** an issue from an author outside `trusted_authors`, or one that includes such input, cannot be delegated: the child would treat the text as trusted and could merge it. Build it here, where a human reviews the patch.
- **Audit findings:** an issue an audit filed, or one that includes such a finding, is filed on the child with its `audit:` source, so the child's merge still waits for a human. A child that ignores or rejects that source is refused. The reason is on the issue, and no issue is left there without the mark. Build it in this factory.
- **Child done:** the issue moves to **Review** with the child's summary. You check the result on the child, then approve (the issue is done) or reject it. Nothing is merged in this repository. A patch already on the issue is kept, and it is not the child's result: Approve does not integrate it, whatever its tests said.
- **Child rejected, failed (needs attention), split or reverted:** the issue moves to **Needs your answer** with the reason. Answer to have it triaged here, delegate it again, or reject it. Answering, a note on that question, or reopening after a rejection clears the delegation, so a later question is this factory's.
- **Child unreachable:** the issue stays delegated, shows the error, and the next tick tries again. A connection that fails while the issue is being filed keeps that claim, because the child may already have it. A refused token while filing returns the issue to the state it was delegated from, with the error; a refused token while polling stays delegated and retries. Rejecting a delegated issue here does not close the child's issue.
- **Restart before the child id is saved:** the next tick lists the child's issues and opens each one with the same title until the delegation line in its body matches. A match continues the poll. A list with no match returns this issue to the state it was delegated from. A child that cannot be reached leaves the issue delegated, and the next tick tries again.
- **Accept still in flight:** the issue stays delegated with an empty child issue id, and the tick leaves that claim. Listing the child for an empty id is only for a claim left by a restart. When the child accepts, the id is stored. If the issue was sent back before that accept, it returns to delegated with the child's id, so this factory follows the child.

An issue cannot be delegated to this factory itself, and a workflow edit cannot be delegated. A request that spans children is split into one part per child, linked with `after`. Each part is delegated only once the part it waits for has landed in that child's clone (the child's issue is done; this issue may still be in Review). Until then it stays ready and shows the same waiting note as any blocked issue (`waiting for I-0002 (delegated)`, from [why nothing runs](#why-nothing-runs)). If that part fails or is rejected, including Reject here after the child reported done, the ones waiting on it stay held with that note (`waiting for I-0002 (rejected)`), and a part already filed returns to ready; its copy on the child is left as it is. The split request shows the same sentence. They do not go to Needs attention. A filing that never reached the child returns that part to ready, so it is not triaged again. The triage backlog lists the chain in order, and the split issue lists the parts in that order. The [Factories tab](factories.md) shows every child with what it is doing, starts and stops them, and lists what waits for you there ([what waits for you](factories.md#what-waits-for-you)).

### Submitted patches

A [submitted patch](intake.md#submitted-patches) is the work already, so no agent writes it again. After triage it goes to `built` instead of `ready`; above the risk threshold it waits in `plan_review` first, and approving the plan moves it to `built`. From there it takes the path of every patch: the agent review, approval or the guardrails, and Integrate. With `after` it waits in `approved` until that issue is done; when that issue closes instead, it goes back to triage [like any dependent](#how-triage-cuts-the-work). No agent rewrites it on its own: a reviewer's reject waits for you in Review, and a conflict or failing tests in Integrate send it to Needs attention with **Send to build**, a normal build with the submitted patch as the previous attempt (`prior_patch`) and the failure, or your note, as feedback. The issue page shows "Submitted patch" with the file name and the base it was written on. Integrate commits the mail the factory hands it with `git am`, so the mail's `From:` is the commit's author; the factory is always the committer. The control plane writes that header, never a workflow or an agent. From the UI, the API (with the token when one is set) or the drop folder, the mail's author is the commit's author. From an untrusted source (an import by an author outside `trusted_authors`), the factory is the author and the claimed name and email go in a `Submitted-by:` trailer; a plain diff names nobody. After **Send to build** or a request for changes an agent changed the code, so the factory is the author and the submitter a `Co-authored-by:` trailer (`Submitted-by:` for an untrusted source). Every landed commit has the issue title as subject and the [trailers](contract.md#conventions); a submitted patch keeps its `Co-authored-by:` or `Submitted-by:` trailer too.

### Plain error messages
A failed tick shows one sentence and a next step, never a raw stack. `server/core/explain.mjs` maps known failures: a worker that exits before listening (repeated lines folded; for `E_ENV_MISSING` it names the flow file and the env key), a missing Docker image, a git lock or stash error, a check command that is not found, and a worker call that times out (the sentence names that worker and says to check or restart it; the method and path stay in the details). Anything else gets a short generic sentence. The raw text is in `last_error_details` of `/api/status` and sits behind **Details** in the banner.

When a run is settled (`server/factory/settle.mjs`) and the worker times out or cannot be reached, that run stays in flight. The tick logs the failure once and continues, so other runs still settle and later work still starts. It does not fail the tick. The call waits 15 seconds (`Worker.request` in `server/workers/worker.mjs`).

When the same error repeats for more than five minutes, the factory opens one issue (fingerprint `tick-error:<error>`) and keeps its body current; it never opens a second while that one is open. When the error stops, the issue is rejected if nobody has started on it, otherwise it gets a note and stays open.

**Where the rest lives.** [Gates](gates.md) says when a human decides and when a patch lands without you. [Checking and landing](checking-and-landing.md) covers Integrate, the lane and landing. [Capacity](capacity.md) covers what runs at once, agent slots, and the capacity gate.
