# Decision: ledger store

**Summary.** Status: **built** (record written 2026-12-04; steps 0 to 9 done, step 7 decided against). The ledger is one interface with more than one place to keep it: files, SQLite (`FACTORY_LEDGER=sqlite`) or Postgres (`FACTORY_LEDGER=postgres`), and `jaiph-factory ledger move` takes it from one to another. Two things came first, because every backend depends on them: no code outside the store changes an issue in place, and the store's writes are asynchronous. A database several factories share is decided against for now, for reasons outside the store ([below](#several-writers-not-now)). Trackers (GitHub, GitLab, Jira) are not stores: they stay import flows that file issues through the API ([intake](intake.md)). [The ledger](ledger.md) owns the file formats; this page owns the plan and how far it has got.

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
- A transition out of a closed state (`done`, `reverted`, `rejected`, `split`) into an open one throws `LedgerConflict`, wherever it comes from: with writes waiting their turn, it can only be a step that read the issue open and wrote after someone closed it. A person's Reopen uses `op.reopen`, the one way back. The refusal is shown in Activity as "refused a late step: …", with the issue, so a run that ended without moving its issue can be traced.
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

### Backups, rollback and a lost database

- **Files and SQLite** are covered by the factory's own backups. The snapshot at a migration and at a release update copies the ledger's folder, `ledger.db` with it, while no factory has it open; a rollback puts the folder back.
- **Postgres is not.** The snapshot copies only the folder (`version.json`, `cache/`), not the schema. A migration that fails halfway, or a release rolled back, restores the folder but leaves the rows as the newer code wrote them. So every migration changes issues through the store (as 0006 and 0007 do), never by editing files, and is safe to run twice. Back up a Postgres ledger with the database's own tools (`pg_dump --schema=…`), or export it to files ([moving a ledger](ledger.md#moving-a-ledger-between-backends)).
- **A lost connection** fails the write that was using it: nothing of the write is kept, memory does not move, and the step that asked for it fails as any failed write does. The next write opens a new connection. A connection that drops while idle is logged and replaced. Connecting waits at most 10 s, a statement 30 s. A connection lost while `COMMIT` is on its way may have committed: every write also leaves a token in its transaction, and the factory looks it up on a new connection, for up to five minutes while the server comes back. Kept, the write succeeds; not kept, it fails as above. If the server never answers, the write fails as not known, and the next write asks again first; if it turns out kept, memory is behind the database, and every write is refused until a restart reads the ledger again.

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
2. **Readers through the store.** Done. The store keeps the ledger through a backend (`server/ledger/file-backend.mjs`): load, write one issue with its log rows, append a dispatch row, read a log, write machine state, patches and attachments, and the stamps the search index checks. `new Store(dir)` still opens the folder; `new Store(dir, {backend})` takes another, and a test runs a store on one that keeps everything in memory. Stats and the improvement audit's digest read the logs and issues through the store. What stays on files, because it is about the folder itself: the drop folder, the snapshot and restore at start and update, migrations, and the digest when an older workflow runs it as a program (the factory hands it off built from the store, on every worker).
3. **Views and `update`.** Done. No code changes an issue in place: `npm test` and the chaos run hold every write to a view to `throw` and find none.
4. **The daily budget reads only the last day of the dispatch log.** Done. `dispatchesSince` finds the start of the window by halving the log (it is appended in time order) and also checks the 50 rows before it for one a clock change wrote out of order. On the real ledger's 6,639 rows a call takes about 0.04 ms.
5. **Asynchronous writes.** Done. Every write returns a promise: `update`, `transition`, `say`, `createIssue`, `saveState`, `logDispatch`, the runs in flight, patches and attachments, and the reads a backend answers (`readPatch`, `logRows`). Writes go through one queue in the store, so `expect`, a draft's version and the next id are checked when a write's turn comes; an idle queue starts a write at once. `Store.open` opens a backend whose load answers later; `new Store` still takes one that answers at once. Machine state still changes in memory first, and its write is awaited.
5a. **What the ledger holds in memory.** Done, after measuring, twice. A first count put 31.8 MB of heap in the real ledger's history rows (12.6 MB), dispatch log (9.8 MB) and issues (7.6 MB). It was skewed: what a backend parses from a file is a slice of the file's text, and a slice keeps the whole text alive. The same ledger read from SQLite took 8.7 MB. The file backend now copies what it loads (about 40 ms at start), and the dispatch log is held from the last day and at least the last 500 rows, with each schedule's last run from the whole log; the whole log stays in the backend (`logRows`). The file ledger takes 8.9 MB. Activity reads the history log's newest 1,000 rows (`historyRows`), not every issue's whole history on each request. Two ways of holding less were built, measured and dropped, each saving about a tenth for more traps in every view: closed issues without their long text, and closed issues' history read back from SQLite on demand.
6. **A SQLite backend.** Done: `server/ledger/sqlite-backend.mjs`, chosen with `FACTORY_LEDGER=sqlite`. One `ledger.db` in the ledger's directory, through Node's own `node:sqlite` (Node 22.5 or later, loaded only when chosen; it prints that it is experimental). An issue and its new log rows are one transaction, so the gap the files have between an issue and its logs is gone. The first open of a folder that holds a ledger of files reads it in and sets the files aside (at first it left them, which step 9 found stale copies in). Patches and attachments are in the database; a caller that needs a file gets one written under `cache/`. Migrations edit files (`state.json`), so a ledger of files at an older schema is not read in: it is started once on files, which migrates it, and then switched. The snapshot at start copies the folder, `ledger.db` with it, before the store opens. A hand edit has no files to edit.
7. **Several writers.** Decided: not now. See below.
8. **A Postgres backend.** Done: `server/ledger/postgres-backend.mjs`, chosen with `FACTORY_LEDGER=postgres` and reached at `FACTORY_LEDGER_URL`. It is the first backend whose every call answers later, so startup opens the store with `Store.open`, and search reads the issues held in memory. `pg` is the factory's one dependency, optional and loaded only here (AGENT.md). Each factory's tables live in their own schema, `FACTORY_LEDGER_SCHEMA` or one named after the ledger's directory. An issue and its log rows are one transaction; the first open of an empty schema reads in a ledger of files at the current schema; attachments are copied to `cache/` on this machine, where they are served from. Its tests run against a real server when `FACTORY_TEST_POSTGRES_URL` is set and are skipped otherwise. A lost connection fails only the write that used it ([above](#backups-rollback-and-a-lost-database)).
9. **Moving between backends.** Done: `server/ledger/move.mjs` and `jaiph-factory ledger move --to <backend>`, any direction ([the ledger](ledger.md#moving-a-ledger-between-backends)). `kept-in.json` records which backend holds the ledger, because reading a ledger into a database left the files behind: switching `FACTORY_LEDGER` back would have started the factory on them, stale, and a switch from SQLite to Postgres would have read in those files rather than the database. A factory now refuses a `FACTORY_LEDGER` that disagrees with the record, and follows the record when it is unset. A move sets aside what the target held, copies through the backends' interface (three small calls added: log rows in order, attachment names and bytes), and compares the copy read back with the source before recording it; then it sets the source aside, so the folder holds one ledger. Reading a ledger of files into a database also lost its attachments (neither database read in `attachments/`), and no test looked; the read-in now carries them.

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
- **Postgres and moves** (2026-12-04, after step 8): a connection the server ends mid-transaction raised an error event on the connection itself, which nothing heard, and that ends a Node process: a restarted database would have stopped the factory. Connections in use and idle are now heard, a failed transaction's connection is not reused, and connecting and statements have time limits. The real ledger (498 issues, 21,799 log rows) moved files → SQLite → Postgres → files → Postgres → SQLite → files, 0.5 to 1.5 s a move, and came back with its logs, patches, attachments and state byte for byte; 58 issue files were rewritten as the factory rewrites any issue it saves (empty fields written out, old risk words as numbers, the old severity dropped).
- **Gaps filled** (2026-12-04, after step 9): the chaos plan adds a person cancelling a run mid-stage and, on Postgres, every database connection cut at once; two invariants check that a closed issue stays closed and that no factory logged a floating write, a write outside the store or an uncaught error (read by hand until now). Chaos seed 4242 passed all ten on Postgres with a cut and a cancel mid-merge; the factory logged the cut connections and carried on. `test/awaited.test.mjs` also reads the tests for store writes nobody awaits. A factory that cannot reach its Postgres ledger at start says which server and database, without the password.
- **Missed earlier, fixed here.** Two tests in `server/boot.test.mjs` failed from step 5 on and were not caught: a test migration's writes were not awaited (the awaited check reads server code, not tests), and the check that only start-up opens a store still looked for `new Store(` after start-up moved to `Store.open`.
- **Last caveats closed** (2026-12-05): a `COMMIT` whose reply is lost is settled by its token (above). `ledger move` sees a factory however it was started (`in-use.json`, and Postgres connections named after the schema), not only through the launcher. The improvement audit on the host gets its digest from the store, so a ledger in a database is not invisible to it; on an ssh host it already did. A refused late step shows in Activity. `ledger set-aside` lists and deletes the copies moves leave. CI runs the Postgres tests against the runner's PostgreSQL and a chaos run on each backend.
- **Found on the way.** A run that settled reset its retry counts in memory without writing them, so a restart brought them back; settling now writes them. Delegation compared records by identity; it compares values.
