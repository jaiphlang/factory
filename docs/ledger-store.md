# Decision: ledger store

**Summary.** Status: **in progress** (record written 2026-12-04). The ledger becomes one interface with more than one place to keep it: today's files, then SQLite, later a database several factories share. Two things come first, because every later backend depends on them: no code outside the store changes an issue in place, and the store's writes become asynchronous. Trackers (GitHub, GitLab, Jira) are not stores: they stay import flows that file issues through the API ([intake](intake.md)). [The ledger](ledger.md) owns the file formats; this page owns the plan and how far it has got.

## The problem

The store (`server/ledger/index.mjs`) reads the whole ledger into memory at start and writes through to files. Memory is the authority while the factory runs; the files are a copy. Every call is synchronous, which is why a step that reads, checks and changes an issue cannot be interrupted, as long as it does not `await` in between.

Four things stand in the way of any other backend:

- **Issues are changed in place.** `getIssue` returns the live object. Callers set its fields, then call `saveIssue`, `transition` or `say`. A failed write leaves memory ahead of disk until a restart; a change with no save is silently lost at the next one. About 30 files outside the ledger do this.
- **One change is several writes.** `say` then `transition` writes the issue file twice. A crash between the issue file and its log rows leaves the two disagreeing.
- **Readers go around the store.** Stats, migrations, release updates, the audit digest and the drop folder read the ledger's files by path.
- **Every call is synchronous.** A database answers later. Making writes asynchronous adds `await` points, and code that checks a state and then changes it can then interleave with another step. Some of it already does: `act()` awaits a cancel and then reads the issue again.

## The decision

| Part | Does |
|---|---|
| **Store** | The factory's model of the ledger: issues, logs, machine state, patches, attachments. Holds issues in memory and hands out read-only views. Every change goes through `update(issue, recipe, {expect})`. |
| **Backend** | Where the ledger is kept: load everything, write one issue with its new log rows, append a dispatch row, write machine state, put and read patches and attachments. Files today; SQLite next. |
| **Callers** | Read views; change an issue only through `update`, `transition`, `say` or `createIssue`. |

### Read-only views and `update`

- `getIssue`, `listIssues` and `findIssue` return a view of the issue. The view reads like the issue, but writing to it is refused.
- `update(issue, (draft, op) => { … })` copies the issue, lets the recipe change the copy (`op.transition(to, by, note)` and `op.say(by, kind, text)` add history and messages to it), writes it, and only then changes the issue in memory. A view taken earlier sees the new values. One recipe is one write, however many fields it changes.
- `expect` (`{state: "review"}`, or a function) is checked against the issue as it is when the write happens. A mismatch writes nothing and throws `LedgerConflict`. It costs nothing while writes are synchronous; once they are not, it is what keeps two steps from both acting on the same state.
- `transition` and `say` stay, as one-line recipes.
- `draft(issue)` hands out a private, writable copy for work that changes an issue in several steps, such as settling a run, where the issue passes through a chain of helpers. `update(draft)` writes it, refreshes it with what was written, and refuses it (`LedgerConflict`) when the issue was written since the copy was made: the store counts each issue's writes. A draft held across an `await` can be refused, so work that waits, such as starting a stage, uses recipes and `expect` instead.
- After a write, a list in the issue (`runs`, `history`, `thread`) keeps its identity, so a view of it taken before shows the new entries. Any other object (`delegated`, `patch`) is replaced, so a view of it taken before keeps what it held, as it did when code assigned a new object.

A write to a view is a change that bypasses the store. `FACTORY_LEDGER_GUARD` says what happens to it:

| Mode | What happens | Used by |
|---|---|---|
| `throw` | Refused with an error naming the issue and the field | `npm test` and the chaos run's factories |
| `warn` | Goes through as before; the factory's log names the place once | The factory, by default |
| `record` | Goes through; its place is appended to `FACTORY_LEDGER_GUARD_LOG` as one JSON line | Finding the places to convert |
| `allow` | Goes through silently | Nothing by default |

The factory stays on `warn` so that a path no test covers keeps working while it is found.

### Not decided here

- **Several factories on one store.** Memory then becomes a cache that another writer can change behind it (Postgres `LISTEN/NOTIFY`, or a version per issue). Decided after the SQLite backend.
- **Machine state** (`state.json`: pause, runs in flight, schedules). Not issue data. It keeps its own small interface; whether it moves into the database or stays on the machine is decided with the previous point.
- **Trackers as stores.** Rejected: a tracker cannot hold patches, runs or the factory's states, it limits request rates, and an outside author could change a request's text after triage. A tracker's issue stays a mirror, kept in step by a flow.

## What it costs

- **Every in-place change is rewritten as a recipe or done on a draft.** Mechanical, but about 200 places.
- **Identity is no longer a test.** Code that asked whether `issue.delegated` was still the object it set compares values now: each delegation records when it was claimed (`at`).
- **A view is a `Proxy`.** Reading through it is slower than reading a plain object; the ledger holds a few thousand issues, so this does not show. `structuredClone` cannot copy a view; code that copies an issue uses the store's `snapshot(issue)`.
- **Asynchronous writes spread.** Every function that writes becomes `async`, and so do its callers. Two checks keep that whole. In `throw` and `warn`, a write nobody awaits is reported: a test fails, the factory logs it. `test/awaited.test.mjs` reads every server file for a write or a call to an async function that is not awaited, returned, chained or marked `void`, and for a call returned inside `try` without `await`, whose failure would skip the `catch`.

## Order of work

Each step ships alone, with `npm test` passing, and the factory keeps working throughout.

0. **Inventory.** Done: about 200 in-place changes in 30 files (most in `actions`, `integrate-settle`, `settle`, `intake`, `verdicts`); 13 files outside the ledger that read its files by path. The guard's record mode replaces the hand count.
1. **This record.** Done.
2. **Readers through the store.** Done. The store keeps the ledger through a backend (`server/ledger/file-backend.mjs`): load, write one issue with its log rows, append a dispatch row, read a log, write machine state, patches and attachments, and the stamps the search index checks. `new Store(dir)` still opens the folder; `new Store(dir, {backend})` takes another, and a test runs a store on one that keeps everything in memory. Stats and the improvement audit's digest read the logs and issues through the store. What stays on files, because it is about the folder itself: the drop folder, the snapshot and restore at start and update, migrations, and the digest when it runs as a program on an ssh host.
3. **Views and `update`.** Done. No code changes an issue in place: `npm test` and the chaos run hold every write to a view to `throw` and find none.
4. **The daily budget reads only the last day of the dispatch log.** Done. `dispatchesSince` finds the start of the window by halving the log (it is appended in time order) and also checks the 50 rows before it for one a clock change wrote out of order. On the real ledger's 6,639 rows a call takes about 0.04 ms.
5. **Asynchronous writes.** Done. Every write returns a promise: `update`, `transition`, `say`, `createIssue`, `saveState`, `logDispatch`, the runs in flight, patches and attachments, and the reads a backend answers (`readPatch`, `logRows`). Writes go through one queue in the store, so `expect`, a draft's version and the next id are checked when a write's turn comes; an idle queue starts a write at once. `Store.open` opens a backend whose load answers later; `new Store` still takes one that answers at once. Machine state still changes in memory first, and its write is awaited.
5a. **Closed issues loaded on demand.** Not started. Moved after step 5: reading a closed issue that is not in memory is a read that waits, which needs the asynchronous store.
6. **A SQLite backend.** Done: `server/ledger/sqlite-backend.mjs`, chosen with `FACTORY_LEDGER=sqlite`. One `ledger.db` in the ledger's directory, through Node's own `node:sqlite` (Node 22.5 or later, loaded only when chosen; it prints that it is experimental). An issue and its new log rows are one transaction, so the gap the files have between an issue and its logs is gone. The first open of a folder that holds a ledger of files reads it in and leaves the files. Patches and attachments are in the database; a caller that needs a file gets one written under `cache/`. Not yet: the snapshot at start and update copies the folder, `ledger.db` with it, but the migrations that edit files (`state.json`) do not reach the database, and a hand edit has no files to edit.
7. **Several writers.** Not started: a decision, with what steps 5 and 6 showed.

## Progress notes

Each finished step adds a line: what changed, anything decided on the way, and what the chaos run showed.

- **Baseline** (2026-12-04, before step 2): `npm test` ran 1727 tests; five failed on the untouched tree and are not this work's: Docker marked suspect after a stop timeout, `docker run` exiting at once, the builder's prompt carrying the skills, the doctor killing a hung build (times out), and the gitleaks allowlist.
- **Views on the real ledger** (498 issues): loading takes about 130 ms. Reading every field of every issue takes 4.7 ms through views and 0.5 ms from plain objects.
- **Memory** (the same ledger, all 498 issues closed): the issues take about 32 MB of heap, some 64 KB each, so a ledger of a few thousand issues holds hundreds of MB. That is what step 5a is for.
- **Step 3** (2026-12-04): `npm test` 1743 tests, the same five failures as the baseline and no write outside the store. Chaos seeds 4242 and 777 passed every invariant, with factories killed while triaging and reviewing, and no refusal or conflict in their logs.
- **Step 5** (2026-12-04): `npm test` 1754 tests, only the baseline's failures, and no write left floating. Chaos seeds 4242 and 31337 passed every invariant on the asynchronous store, with factories killed while reviewing, and nothing floating, refused or conflicting in their logs. On the way the checks found writes inside `filter` and `forEach` callbacks (splitting a request, the design note after Integrate), a promise read as true (`refusesPaths` in a condition), `readPatch(...) ?? ""` on a promise, a return inside `try` that skipped its `catch` (a refused patch answered 409, not 400), and a submitted patch refused from a read of the scheduler's state; refusing it is now a step of the tick.
- **The suite on SQLite.** With `FACTORY_LEDGER=sqlite`, the ledger's own tests pass except the three that edit issue files by hand. See the step 6 note for the full run and the chaos run on it.
- **Found on the way.** A run that settled reset its retry counts in memory without writing them, so a restart brought them back; settling now writes them. Delegation compared records by identity; it compares values.
