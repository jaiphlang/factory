# Architecture

**Summary.** Jaiph Factory is a versatile orchestration layer on top of agentic development, focused on orchestration, communication between human and agents, and tracking progress. It is a control plane (Node, no dependencies) that drives Jaiph workflows through `jaiph serve`. The workflows do the work; the control plane owns the clock, the ledger and the gates. This page is the map: the packages, which may import which, and the contracts between the parts. Read it before changing a boundary.

For what the factory does, see [The pipeline and its gates](pipeline.md). For the rules that keep this code easy to change, see [AGENT.md](../AGENT.md).

## The parts

```
bin/factory          launcher: init, start, demo, restart, stop. restart and stop find it through launcher.json in the state directory; the socket is a short path, not in that directory. It starts the factory again on Restart, and releases launcher.json and the socket before a fresh launcher when its own file changed. A release update that is not healthy in time is checked out back to the previous tag and restored before that version starts
bin/release          helpers for the release workflow: notes, tag check, image inputs, the npm publish gate
.github/workflows/   CI, the secret scan and the release (docs/releases.md)
server/              the control plane
web/                 the UI: static files, ES modules, no build step; web/vendor holds Mermaid
flows/               the default workflows, copied into a repository by init
skills/              the skills copied by init: the audits' (docs-parity, diataxis, security-audit), ui-density and parent-factory
contract.json        the defs the control plane calls, with their parameters
demo/                a deterministic stand-in agent and usage command
docker/              the agent worker image for Docker isolation
test/                end-to-end tests and the architecture check
chaos/               the chaos run: several factories, seeded faults, invariants (not part of npm test)
```

## Server packages and layers

Imports point only downward. A file outside a package imports only that package's `index.mjs`; `core` has no index because each of its files is a small public leaf.

| Layer | Package | What it is | May import |
|---|---|---|---|
| 4 | `server/main.mjs` | Composition root: builds everything and starts the tick. | everything below |
| 3 | `server/boot.mjs` | Start-up: schema check, snapshot, migrations, restore. Keeps the snapshot a release update still names. | `core`, `ledger`, `migrations`, `workspace` |
| 3 | `server/http/` | The API and the static file server. One file per group of routes. | `core`, `ledger`, `workspace`, `web/lib/settle-fold.js` |
| 2 | `server/factory/` | The foreman: the tick, the stages, settling runs, the gates. | `core`, `workers`, `workspace` |
| 1 | `server/migrations/` | Numbered migrations. Each names what it touches and has an idempotent `up`. factory.json keys are committed; workflow files are not edited. | `core` |
| 1 | `server/ledger/` | The database: Markdown issues, CSV logs, and the search index derived from them. The store holds them in memory; a backend keeps them (`file-backend.mjs`, the files; `sqlite-backend.mjs`; `postgres-backend.mjs`), `kept-in.json` says which, and `move.mjs` moves a ledger between them ([Decision: ledger store](ledger-store.md)). | `core`, `web/lib/fuzzy.js` |
| 1 | `server/workspace/` | The repository side: config, the clone, files under `.jaiph`, skills, the run journal and its archive, graphs, `init`, the UI token, the affected-test selection (`affected-tests.mjs`, also run by the workflows as a program so it imports only Node), release-update rollback (`update.mjs`), the launcher lock (`launcher.mjs`: pid file, short socket, restart and stop), the crash handler and the launcher's restart plan (`crash.mjs`), what a release publishes (the npm publish gate is `publishDecision` in `release.mjs`), the npm registry update check (`npm-update.mjs`), and the GitHub release check with the install kind and the reason Update is off, kept in memory (`release-check.mjs`). | `core` |
| 1 | `server/workers/` | Clients for the `jaiph serve` processes. | nothing |
| 0 | `server/core/` | Pure helpers: cron, CSV, patch inspection, safety and scores, errors, text, masking secrets, GitHub names in API paths, upgrade manifests, the ledger schema, and git as the factory runs it (`git.mjs`: a timeout, no optional locks). | `core` only |

The HTTP layer never imports the factory: `main.mjs` hands it the objects it needs. The factory never imports the ledger: it receives the store.

Start checks the schema and runs migrations in [server/boot.mjs](../server/boot.mjs) before it reads factory.json and before the workers start, so a renamed key is what that read sees. [main.mjs](../server/main.mjs) calls it and stays the composition root. The migrations are [server/migrations/](../server/migrations/). A factory.json migration commits the rewritten file; a workflow migration opens upgrade issue(s) and leaves the workflow files unchanged ([Updating](updating.md#migrations)).

The server loads nothing from `web/` except the shared files listed in `SHARED` in `test/architecture.test.mjs`: leaves that import nothing, so the browser and the server run the same code. Today that is `web/lib/fuzzy.js`, the palette's fuzzy match, which the ledger's issue search uses to rank ids and titles, and `web/lib/settle-fold.js`, which folds a triage settle into one History and Activity row.

### Inside `server/factory`

`index.mjs` holds the `Factory` object (settings, budget, `dispatch`, the tick). Each topic is a file of functions that take the factory as their first argument, attached as methods by `topics.mjs`. To find a method, search for `export function <name>`.

| File | Topic |
|---|---|
| `stages.mjs` | The stages and how each def is called; whether the workflows serve a def (`needsDef`). |
| `settle.mjs` | What happens when a run finishes; the `.jaiph` path rules. Settling works on a draft of the issue (`store.draft`). |
| `settle-review.mjs` | Settling the agent review: the review record a result becomes, and where the patch goes next. |
| `integrate.mjs` | Integrate, the merge queue: which approved patches go as one batch, in landing order, and starting the run. |
| `integrate-settle.mjs` | Settling Integrate: landing its bundle on the clone, the guard on what lands, where each patch goes next, and the note on patches that no longer apply. |
| `commit-message.mjs` | The commit a landed issue becomes: subject, trailers and author, written into the patch Integrate gets. |
| `scheduler.mjs` | The one pure scheduler: `schedule(state, policy, now)` returns what starts next and one wait reason per waiting issue. Its rules sit in `schedule/` (`after.mjs`, `overlap.mjs`, `lane.mjs`, `picker.mjs`, the cycle-free wait graph `graph.mjs`, and `state.mjs`, which reads the factory into the state). No other module reads the slot, lane, overlap or `after` rules ([capacity](capacity.md#how-the-scheduler-decides)). |
| `after-links.mjs` | Acting on `after`: refusing one that would close a cycle, and sending an issue whose dependency closed to a person. |
| `gates.mjs` | The auto-approve decision after the agent review: every reason a patch waits for a human. |
| `verdicts.mjs` | What the [scores](scores.md) and the reviewer decide: ask after a build, build again, back to triage. |
| `actions.mjs` | What a human can do to an issue, and in which states. |
| `dependents.mjs` | The issues that wait for one (`after`, down the chain), and what happens to them when it closes without landing. |
| `assistant.mjs` | The Help page's assistant: its snapshot of issues and settings, its limits, starting the `ask` run and reading its answer. |
| `clone.mjs` | Sync, undo and saves from the UI: every write to the clone except Integrate's landing. A sync's or an undo's rewritten commits arrive as a bundle and are checked before the clone moves; landed issues' commits follow the rewrite. |
| `usage.mjs` | The capacity gate: asks the workflows, holds, passes the readings on with `out_of_quota` and `spend` added. |
| `spend.mjs` | Each provider's prompt minutes per stage, today and this week, from the run journals; not a topic. |
| `agent-policy.mjs` | The constants the factory reads from the workflows' `lib/agents.jh`: `deep_up_to_safety` and the stage budgets; not a topic. |
| `budget.mjs` | Stopping a run past its time budget, keeping its partial work, and leaving its issue for a person. |
| `release-update.mjs` | Update to a newer release from the UI: the wait for no run in flight, giving up after 30 minutes, Cancel update, the worker image pin, `pending-update.json` and the restart ([the release check](updating.md#the-release-check)). |
| `watchdog.mjs` | The check at the end of every tick: stuck runs and issues, the fixes that need no agent, the symptoms that need a diagnosis. |
| `cancel.mjs` | The one way to cancel a run: records `cancelled_by` as `{caller, reason}`, logs one line, and tells settling when the factory itself cut a run off (`core/cancel.mjs` has the pure part). |
| `doctor.mjs` | Dr. Watson: handing it a hung run, and carrying out its finding (cancel, restart, file an issue, start the stage again). |
| `run-dir.mjs` | Which directory is the run the factory dispatched: the one its worker reported, kept on the active entry, else the lookup by id ([Finding a run by its id](ledger.md#finding-a-run-by-its-id)); not a topic. |
| `liveness.mjs` | Whether a run is printing: when its step captures last grew, for the watchdog and before Dr. Watson acts. |
| `archive.mjs` | The run archive's clock: what stays in the runs directory, the move at start and daily, the cap, and their Activity entries. |
| `pause.mjs` | Machine sleep for the watchdog: a pause between two ticks, its grace period, and how much of a span it covers. |
| `slots.mjs` | The agent slots: starting what the scheduler returns, one start at a time, due schedules waiting in line, and what Settings shows about them. |
| `start-failures.mjs` | A stage that cannot start: passing the issue over, its growing pause, and Needs attention when it alone keeps failing. |
| `tick-guard.mjs` | The hung-tick guard: a timer beside the ticks that restarts the factory when one tick never ends. |
| `waiting.mjs` | The scheduler's wait reasons written onto the issues and counted (blocked, slot, lane, capacity), and the guard that reports a wait cycle. |
| `settings.mjs` | Settings and schedules as commits to factory.json, and this machine's overlay in state/local.json; moving old ledger settings into factory.json. |
| `schedules.mjs` | Adding, changing and removing schedules; what a schedule may call and on which worker; starting one; its last run, with any findings it returned. The factory names no schedule def. |
| `audits.mjs` | Filing the findings a scheduled run returns as `audit:` issues. The improvement audit's pre-pass is `improvement-digest.mjs` (journals in `improvement-journals.mjs`). |
| `outcomes.mjs` | How an issue filed from outside ended, in one sentence, and marking it reported: what `GET /api/issues?unreported=1` lists for an import's write-back; not a topic. |
| `delegate.mjs` | Child factories: delegating an issue over the child's API and polling its outcome. |
| `chain.mjs` | Order across children: a part is delegated only after the one it waits for has landed in its child, and a failure holds the rest. |
| `factories.mjs` | The tree of factories: each one's stage, the parent and children around this one, starting and stopping a child. |
| `descendants.mjs` | Reading the data of the factories below: this one's progress, a child's or grandchild's issues, progress and runs, the child's landed snapshot, and the agents' read-only copy. |
| `needs.mjs` | Issues waiting for a human on a factory below, and posting one allowed action there. |
| `siblings.mjs` | A declared sibling's landed snapshot: ask the parent, mount it read-only when it is on this machine, or leave a note. |
| `remote.mjs` | The client for another factory's API, with its token, which is stripped from anything sent back; not a topic. |
| `tighten.mjs` | The merge-policy comparison: a child's four gate values apply only when stricter than its parent's. Not a topic. |
| `parent-policy.mjs` | The parent's last policy, read over its API, and the effective merge settings a child runs with. |
| `drift.mjs` | The code each half runs: the clone's newer factory code, and whether a ship brought your checkout code this process does not run (a restart is due); Ship pulls and any restart step restarts. |
| `workflows.mjs` | The workers and the clone's workflows: a fresh agent container after a change, tried again until it starts; workers that cannot load them, started again; the one issue that fixes them. |
| `dropfolder.mjs` | The drop folder: a regular file becomes an issue or a submitted patch. A symlink is not read (`inbox-file.mjs`). |
| `fields.mjs` | Recording a change to priority, after, tier, effort or safety; not a topic. |
| `intake.mjs` | Workflow edits by prompt, the first-start workflow edit. |
| `submit.mjs` | Submitted patches: reading a patch file into one mail on its base, the gates before triage, what triage and the build get. |

## Web

`web/app.js` is the router and the refresh loop. `web/design-preview.html` and its `web/design-preview.js` are the design preview, a standalone page outside the router ([Visual guide](visual-guide.md)). `web/views/` has one module per page; `web/lib/` has what they share (`lib/dom.js` has `h()` and `icon()`, an inline SVG from path data). `lib` never imports `views`. `lib/diagram.js` loads the vendored Mermaid and draws ` ```mermaid ` blocks for `prose()` and the graphs for `lib/graph.js` ([Diagrams](diagrams.md)). The page polls and redraws only when what it shows has changed (`paint` in `lib/state.js`). `lib/api.js` keeps the last answer to each GET and shares a GET already in flight. Navigating draws from those answers at once and asks the server only for the ones older than one poll (2.5 s) or missing; a change only the page knows about (a filter, a tab, a form opening, the legend link) calls `hooks.redraw()` and sends nothing. A draw that misses a cached answer paints nothing until the network answers. Any write drops the cache, so an action is always followed by fresh answers. A failed poll after the first paint leaves the last good page and shows an error; a later successful poll removes that error. That error and an action's error are kept as data in `lib/dom.js` and drawn by `banners()` with the page's other notices ([placement](visual-guide.md)); setting or clearing one repaints from the cache and asks the server nothing. A running step or run shows elapsed time from its start, updated in place every second without redrawing (`lib/time.js`): the timer pauses while the tab is hidden and stops when the view is replaced.

Keyboard: `lib/shortcuts.js` has the pure matching (single keys, two-key chords with a 1 s timeout, typing targets ignored except Esc and Mod+Enter) and the palette's filter (a command may have no `keys`, like the theme switch: it shows in the palette, not in the cheat sheet or Help's Shortcuts; optional `aliases` are extra words it matches), which scores with the shared `lib/fuzzy.js`. `views/commands.js` is the registry: `g` + a letter goes to a page (the letter is underlined in the top nav tab's name), `f` + a letter opens the issues at a pipeline station (the letter is underlined in the station's name on the line), `a` + a letter clicks the issue view's button tagged `data-cmd`, so an action is on only when its button is visible and not disabled. `mod+Enter` (`primary`) clicks the first visible, enabled button tagged `data-primary` (the green one: Send on New issue, Approve, Send feedback, Request changes, Accept, Send answer), also from a textarea. `Esc` (`cancel`, off while the palette or cheat-sheet is open, which close first) clicks the first visible, enabled button tagged `data-cancel` and shows an Esc chip on it: Cancel on the New issue, schedule add/edit, New skill, Import skill and Edit with a prompt forms, and Done while editing a plan. A Cancel inside a form is skipped while any of its text fields holds typed text (the schedule form: while any field differs from how it opened), so Esc never loses a draft: that Cancel's Esc chip is struck through and its title and aria text say Esc is off until the text is cleared; the answer, feedback and review forms have no Cancel button, so Esc does nothing there; Done keeps the edits. Esc in a comment box still keeps the comment. `mod+←` / `mod+→` (`prev-issue`, `next-issue`) open the previous or next issue in the issues list order while an issue is open; ignored in text fields and with Shift or Alt, off at the ends. Retry on Needs attention is mouse-only: no `data-primary`, no chip, no `a t` chord. `app.js` installs the one keydown listener; `views/palette.js` is the Ctrl/Cmd+K palette (also `/`) and the `?` cheat-sheet. The palette filters commands in the browser and always lists them above issues, each command label marked `> `; the highlighted row is `--blue` like the shortcut highlight; commands leave at least three of the eight rows to issues. With an empty query it lists them and the issues that need you. As the user types it asks `GET /api/search` (150 ms debounce) for issues, which `server/ledger/search.mjs` answers from the ledger's search index ([how search matches](ledger.md#the-search-index)); issues keep the server's order (relevance, newest first among equals; id and title matches use the same fuzzy match, `lib/fuzzy.js`, shared with the server), and matches in an issue's text follow with a snippet, keeping up to three of the eight rows. Enter before the answer waits for it. `app.js` hands the registry to `hooks.commands`; `views/parts.js` `commandButton` and `keyHint` read it to show a GitHub-style inset `kbd` chip on a button (compact glyphs such as ⌘↵; readable form stays in `title` / `aria-keyshortcuts`; UA `kbd` border and padding are reset so the chip stays in the label line), `aria-keyshortcuts` and a tooltip on a nav link, and the readable hint on the Help page's Shortcuts list. `views/help.js` draws the Help page from `views/help-content.js` (plain data: shortcuts, pipeline stages, version and non-secret config from `GET /api/status`, FAQ); a labelled Search field filters it in the browser, with no request, and the shortcuts list lays out in columns. The right-hand column (below on narrow screens) is `views/assistant.js`, which keeps the chat in the page and polls `GET /api/assistant/:run_id` for each answer ([The assistant](assistant.md)).

## Contracts

Change these deliberately, with their tests.

- **Control plane to workflows.** The defs in [contract.json](../contract.json): names and parameters, one per stage plus what the factory itself needs ([the workflow contract](contract.md)). Its `optional` defs may be missing: `capacity_quota`, `ask` ([the assistant](assistant.md)) and `doctor` ([the watchdog](watchdog.md#the-doctor)); when present they keep their parameters. `capacity_quota` is the capacity check that also receives the out-of-quota marks, so a tier can skip a provider that is out of quota ([the workflow contract](contract.md)); `capacity` stays required for now. Schedules call other exported defs by name, from `factory.json`; those are customization, not contract, and the control plane names none of them ([schedules](schedules.md)). Results are one JSON object per def; the fields are read in `server/factory/settle.mjs` (Integrate's in `server/factory/integrate-settle.mjs`), the optional score fields (`optional_results`) in `server/core/scores.mjs`, and the cited excerpts (`key_changes`) in `server/core/key-changes.mjs`. A workflow change that breaks the names or parameters fails in Integrate and is refused when it goes live, by one check in `flows/lib/contract.jh`.
- **Workflows to control plane.** A build and a workflow edit each leave `changes.patch` in the run's artifacts; Integrate, sync and undo leave a bundle, and an undo of a shipped commit leaves `undo.patch`. The control plane reads the patch as data (`server/core/patch.mjs`); it does not trust what the def reports about it.
- **Worker split.** `HOST_DEFS` in `server/workers/index.mjs` names the defs the factory runs on the host worker because they write to the clone or your checkout. They never run where agents run. Integrate, sync and undo run where agents run and return their commits as a bundle, which the control plane checks and applies to the clone. A schedule names its own worker (`"worker": "host"` for a tracker import, which needs the token and the API).
- **Workflows to the API.** A flow on the host worker reaches the API through `FACTORY_API`, a file with `{url, token}` written after the server listens (`server/core/api-file.mjs`). That token opens only the issue calls (`FLOWS_CALLS` in `server/http/index.mjs`).
- **Ledger.** The file formats in [The ledger](ledger.md).
- **HTTP guards.** Host allowlist, same-origin, JSON-only writes, the token, and with [accounts](configuration.md#accounts) the session and the role of each route: the identity, sessions and sign-in are `server/http/accounts.mjs`, `sessions.mjs` and `github-login.mjs` (the one provider behind a small interface), the role table is `server/core/roles.mjs`, and who a write is recorded as is `server/core/actor.mjs` ([attribution](accounts.md#attribution)) (`server/http/index.mjs`).
- **Parent to child.** A parent factory calls a child's own API (`POST /api/issues`, `GET /api/issues`, `GET /api/issues/:id`, for the tree `GET /api/factories` and `POST /api/pause`, for its data `GET /api/issues`, `/api/progress`, `/api/runs` and `/api/children/...`, and `POST /api/issues/:id/action` for one issue action) with the child's token (`server/factory/delegate.mjs`, `server/factory/factories.mjs`, `server/factory/descendants.mjs`, `server/factory/needs.mjs`). A child that names its parent asks it for `GET /api/factories` (see [the tree of factories](factories.md)) and for `GET /api/status` to read the merge policy it can only tighten ([The parent](factories.md#the-parent)). What those calls decide is in [the pipeline](pipeline.md#delegating-to-a-child-factory) and [what waits for you](factories.md#what-waits-for-you). The UI token is in [Configuration](configuration.md#the-ui-token); child tokens in [Child tokens](factories.md#child-tokens).

## Tests

- Unit tests sit next to the file they test: `server/*/*.test.mjs`, and the scheduler's rules in `server/factory/schedule/*.test.mjs`.
- End-to-end tests are in `test/`, one file per topic, sharing `test/harness.mjs`: the real control plane, a real `jaiph serve` worker, a scratch repository, and the hand-written stub workflows in `test/fixtures/stub-flows` (README there: the markers that pick an outcome, and where each real-flow assertion went). Every test factory runs the stub set, never the shipped `flows/`; `test/stub-flows.test.mjs` keeps its defs and parameters equal to `contract.json` and `flows/factory.jh` and fails a test that sets up a factory on the shipped flows. The shipped flows are tested by their own `flows/**/*.test.jh`.
- `test/architecture.test.mjs` enforces the layers, the import and size caps, and the shape of these docs.
- `test/awaited.test.mjs` checks that every ledger write and every call to an async function in the server is awaited ([Decision: ledger store](ledger-store.md)).
- `jaiph test flows` runs the prompt-mocked workflow tests.
- `npm run chaos` is the [chaos run](chaos.md): several factories on one repository under seeded faults, checked against invariants. It is slow and not part of `npm test`; `test/chaos.test.mjs` covers its parts.
