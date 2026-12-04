# Decision: ledger store

**Summary.** Status: **built** (record written 2026-12-04; steps 0 to 6 done, step 7 decided). The ledger is one interface with more than one place to keep it: files, SQLite (`FACTORY_LEDGER=sqlite`) or Postgres (`FACTORY_LEDGER=postgres`). Two things came first, because every backend depends on them: no code outside the store changes an issue in place, and the store's writes are asynchronous. A database several factories share is decided against for now, for reasons outside the store ([below](#several-writers-not-now)). Trackers (GitHub, GitLab, Jira) are not stores: they stay import flows that file issues through the API ([intake](intake.md)). [The ledger](ledger.md) owns the file formats; this page owns the plan and how far it has got.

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
| **Backend** | Where the ledger is kept: load everything, write one issue with its new log rows, append a dispatch row, write machine state, put and read patches and attachments. Files (`file-backend.mjs`), SQLite (`sqlite-backend.mjs`) or Postgres (`postgres-backend.mjs`); `backends.mjs` picks one. |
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

### Several writers: not now

Steps 5 and 6 give the store what one more writer would need on its side: asynchronous writes, a queue, and a check made when each write's turn comes. They do not make a shared ledger safe, for reasons outside the store:

- **One tick.** The scheduler assumes it is the only one starting runs. Two factories ticking on one ledger would start the same stage twice. A shared ledger needs a lease first: one factory ticks, the other waits.
- **Machine state is one machine's.** `state.json` holds the runs in flight on this machine's workers, the pause and the clone's sync. It stays per factory; only issues and logs would be shared.
- **Memory is the authority.** A second writer changes the backend behind it. That needs a version per issue kept in the backend (today the store counts only its own writes) and a way to hear of changes (SQLite's `data_version`, Postgres `LISTEN/NOTIFY`), re-reading on a conflict.
- **Postgres alone does not change this.** The Postgres backend (step 8) keeps one factory's ledger; a schema per factory keeps factories on one database apart, not working on the same issues.

Until a second factory on one ledger is wanted, a factory per repository with [child factories](factories.md) covers several machines.

### Not decided here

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
5a. **What the ledger holds in memory.** Done, after measuring, twice. A first count put 31.8 MB of heap in the real ledger's history rows (12.6 MB), dispatch log (9.8 MB) and issues (7.6 MB). It was skewed: what a backend parses from a file is a slice of the file's text, and a slice keeps the whole text alive. The same ledger read from SQLite took 8.7 MB. The file backend now copies what it loads (about 40 ms at start), and the dispatch log is held from the last day and at least the last 500 rows, with each schedule's last run from the whole log; the whole log stays in the backend (`logRows`). The file ledger takes 8.9 MB. Activity reads the history log's newest 1,000 rows (`historyRows`), not every issue's whole history on each request. Two ways of holding less were built, measured and dropped, each saving about a tenth for more traps in every view: closed issues without their long text, and closed issues' history read back from SQLite on demand.
6. **A SQLite backend.** Done: `server/ledger/sqlite-backend.mjs`, chosen with `FACTORY_LEDGER=sqlite`. One `ledger.db` in the ledger's directory, through Node's own `node:sqlite` (Node 22.5 or later, loaded only when chosen; it prints that it is experimental). An issue and its new log rows are one transaction, so the gap the files have between an issue and its logs is gone. The first open of a folder that holds a ledger of files reads it in and leaves the files. Patches and attachments are in the database; a caller that needs a file gets one written under `cache/`. Migrations edit files (`state.json`), so a ledger of files at an older schema is not read in: it is started once on files, which migrates it, and then switched. The snapshot at start copies the folder, `ledger.db` with it, before the store opens. A hand edit has no files to edit.
7. **Several writers.** Decided: not now. See below.
8. **A Postgres backend.** Done: `server/ledger/postgres-backend.mjs`, chosen with `FACTORY_LEDGER=postgres` and reached at `FACTORY_LEDGER_URL`. It is the first backend whose every call answers later, so startup opens the store with `Store.open`, and search reads the issues held in memory. `pg` is the factory's one dependency, optional and loaded only here (AGENT.md). Each factory's tables live in their own schema, `FACTORY_LEDGER_SCHEMA` or one named after the ledger's directory. An issue and its log rows are one transaction; the first open of an empty schema reads in a ledger of files at the current schema; attachments are copied to `cache/` on this machine, where they are served from. Its tests run against a real server when `FACTORY_TEST_POSTGRES_URL` is set and are skipped otherwise.

## Progress notes

Each finished step adds a line: what changed, anything decided on the way, and what the chaos run showed.

- **Baseline** (2026-12-04, before step 2): `npm test` ran 1727 tests; five failed on the untouched tree and are not this work's: Docker marked suspect after a stop timeout, `docker run` exiting at once, the builder's prompt carrying the skills, the doctor killing a hung build (times out), and the gitleaks allowlist.
- **Views on the real ledger** (498 issues): loading takes about 130 ms. Reading every field of every issue takes 4.7 ms through views and 0.5 ms from plain objects.
- **Memory** (the same ledger, all 498 issues closed): 31.8 MB of heap at first, 8.9 MB after step 5a, most of the difference the files' text that parsed slices kept alive.
- **Step 3** (2026-12-04): `npm test` 1743 tests, the same five failures as the baseline and no write outside the store. Chaos seeds 4242 and 777 passed every invariant, with factories killed while triaging and reviewing, and no refusal or conflict in their logs.
- **Step 5** (2026-12-04): `npm test` 1754 tests, only the baseline's failures, and no write left floating. Chaos seeds 4242 and 31337 passed every invariant on the asynchronous store, with factories killed while reviewing, and nothing floating, refused or conflicting in their logs. On the way the checks found writes inside `filter` and `forEach` callbacks (splitting a request, the design note after Integrate), a promise read as true (`refusesPaths` in a condition), `readPatch(...) ?? ""` on a promise, a return inside `try` that skipped its `catch` (a refused patch answered 409, not 400), and a submitted patch refused from a read of the scheduler's state; refusing it is now a step of the tick.
- **Step 5a** (2026-12-04): `npm test` 1756 tests, only the baseline's failures, nothing floating.
- **The suite on SQLite** (2026-12-04): `FACTORY_LEDGER=sqlite npm test` ran 1754 tests. Of the 21 that failed, seven are the baseline's and Docker's timing; the other fourteen read or write the folder's files themselves (issue Markdown, the CSV logs, `state.json`, migrations of `state.json`), which a database does not have. None came from the backend. Chaos seeds 4242 and 777 passed every invariant on SQLite, with factories killed while reviewing and at any time.
- **Step 8** (2026-12-04): the Postgres tests passed against PostgreSQL 17. Chaos seeds 4242 and 777 passed every invariant with three factories on one database, each in its own schema, killed while reviewing and at any time; their ledger folders held no issue files, and the rows were in Postgres.
- **Found on the way.** A run that settled reset its retry counts in memory without writing them, so a restart brought them back; settling now writes them. Delegation compared records by identity; it compares values.
