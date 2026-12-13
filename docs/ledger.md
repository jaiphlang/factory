# The ledger

**Summary.** The factory's only database is a folder of open files: one Markdown file per issue, three append-only CSV logs, the patches, one small JSON file of machine state, and a search index derived from the issue files. This page is the owner of that layout, of the file formats, and of how search reads them.

The store keeps these files through its file backend (`server/ledger/file-backend.mjs`); SQLite (one `ledger.db` in the folder) or Postgres can keep the same ledger instead ([moving a ledger](#moving-a-ledger-between-backends), [Decision: ledger store](ledger-store.md)). The ledger lives in `.jaiph/factory/state/ledger` (or `$FACTORY_STATE/ledger`). The state directory ignores itself, so it never shows in `git status`. The control plane is the only writer. Docker does not mount this folder. On an ssh host the [improvement audit](schedules.md#the-improvement-audit) receives `history.csv`, `runs.csv` and `issues/` of a ledger kept in files read-only under `/ledger`; `state.json` stays on the host ([isolation](isolation.md)). `version.json` and `backups/` sit beside the ledger; see [Updating the factory](updating.md).

```
issues/I-0007.md       one issue: header fields, request, plan, conversation
history.csv            every state change of every issue (append-only)
runs.csv               every run started for an issue, and how it ended (append-only)
dispatch.csv           every run the factory started, and control events (append-only)
patches/I-0007.patch   the issue's current patch
attachments/           images issues refer to, named by a hash of their content
state.json             pause state, runs in flight, child tokens added in the UI, last readings, ships, and old settings not yet moved into factory.json
search-index.json      which issues hold which words: a cache, safe to delete
inbox/                 drop folder: a .md or .txt file becomes an issue, a .patch or .diff file a submitted patch
```

## An issue file

```markdown
---
id: "I-0007"
type: "change"
title: "Fix the flaky retry test"
state: "review"
safety: 9
patch: {"files":1,"insertions":2,"deletions":0,"check":"passed","id":"…"}
---

# I-0007: Fix the flaky retry test

<!-- factory:section request -->
The retry test fails one run in ten.

<!-- factory:section plan -->
### Goal
…

<!-- factory:message {"at":"2026-01-01T02:00:00.000Z","by":"human","kind":"answer"} -->
The parser.
```

- **Header.** Every short field is `key: <JSON value>`, so the file is readable and exact. The fields are listed in [issue-file.mjs](../server/ledger/issue-file.mjs).
- **Sections.** The long texts (request, plan, question, requested changes, error) follow, each introduced by an HTML comment that does not show when the file is rendered.
- **Messages.** The conversation, in order, each with who said it and when.
- **Priority.** `priority` is `"very high"`, `"high"`, `"medium"`, `"low"` or `"lowest"`. A file written before priorities existed has none and reads as medium. What it decides is in [the pipeline](pipeline.md#priority). `safety` is triage's rating, 1-10, and optional `suggested_safety` an integer 1-10 the requester set; older files omit it. A file written before safety has `risk` and `suggested_risk` instead: the store reads them as 11 minus the value, whatever the backend, and the issue is stored with safety the next time it is written. Older files may still carry an ignored `severity` key.
- **Links.** `parent` is the request triage split this issue from, `children` where a split request went, `after` the issue this one waits for, `child` the child factory a part is for (set at triage, before it is delegated), `hold` the plain reason a split request's chain is held, or empty, `untrusted` the untrusted request that was folded in or referenced, `audited` the audit-filed issue it was split from, absorbed or references, and `delegated` the child factory and child issue id an issue was delegated to, with that issue's last known state and `at`, when this delegation was claimed (older records have none), which tells it from a later delegation to the same child. `form` holds the checked fields of a question triage asked with a form ([the pipeline](pipeline.md#questions-with-a-form)), or null.
- **Images.** Text refers to an image with an ordinary Markdown image whose target is `attachments/<hash>.png`. Only PNG, JPEG, GIF and WebP are kept, judged by their content, up to 10 MB each.
- **Forgery.** A line of free text that looks like one of these markers is written with a leading backslash, so no request or agent answer can add a section.

## The logs

All three are CSV with a header row and RFC 4180 quoting, so a multi-line note is still one record.

| File | Columns | A row is written when |
|---|---|---|
| `history.csv` | `at, issue, from, to, by, note` | an issue changes state, or a tracked field (priority, after, tier, effort, safety) |
| `runs.csv` | `at, issue, run_id, def, status` | a run starts, and again when its status changes; the last row for a `run_id` wins |
| `dispatch.csv` | `at, kind, def, run_id, issue, stage, schedule, connector, by, note` | the factory starts any run (`kind` is `run` for agent work, `system` for scripts) is paused or resumed (`control`), lands a patch (`integrate`), starts or stops a child factory (`child`), or moves runs to the archive or deletes archived ones (`archive`); `connector` is filled only in rows older factories wrote; a run's `note` is its label, such as `merge (check only)`, shown on the issue's run |

A field-change row uses the same columns: `from` and `to` are the old and new values as text (a safety of 9 is `"9"`, in memory as after a reload), `note` is `priority medium → low`. Reload recognises it by that arrow in the note, not by the first word alone, so a state note such as auto-merge's `safety 9 and confidence 8 meet your minimum…` stays a state change. Rows written before safety keep their `risk` notes: the log is append-only. Older ledgers have no field-change rows.

The daily budget counts the `run` rows of the last 24 hours in `dispatch.csv`. The Floor's Run stats and End to end stats (`GET /api/stats`) read these three logs through the store, never git, and cache for a minute.

## The search index

The palette's issue search (`GET /api/search?q=`) reads `search-index.json`, not the issues. The issue files stay the only source of truth: the index is derived from them, never edited by hand, and safe to delete.

- **What it holds.** Each issue's id and title, and a map from lowercase whole words (letters, digits and `_`) to issue ids. The words come from the issue's id, title, summary, request, plan, question, requested changes and conversation; not its error, patch, attachments or runs.
- **Keeping it current.** Saving an issue updates the index in memory, and the file is written once a burst of saves is over (about a second). If that fails, the issue is still saved, and search goes on from the index in memory. Each entry carries the size and modification time of the issue file it was read from. The first search after a start compares them with the issue files and reads again, one file at a time, every file that is new or changed, including one edited while the factory was stopped; later searches rely on the saves. A missing, unreadable or outdated index is rebuilt the same way, and so is one deleted while the factory runs.
- **A query** is literal text. Id and title match as the palette matches commands (letters in order, case-insensitive), and those issues come first. Otherwise every word of the query must appear as a whole word: `tokeniz` does not find `tokenizer`. There is no stemming.
- **The answer** is at most eight issues: id, title, and for an issue that matched outside its title, a line of text around the first matching word. Up to three of the eight are kept for those, so loose title matches on a large ledger do not hide them. Search opens only the files of the issues it returns with that line.

## The run archive

`jaiph serve` reads every run in the runs directory each time a worker starts, so old runs move out of it into `state/archive`. Patches stay in `ledger/patches`.

```
archive/runs/2026-01-01/10-00-00-factory.jh/   an archived run, laid out as in .jaiph/runs
archive/runs/2025-11-30.tar.gz                 a day compressed under the cap: 2025-11-30/<run>/...
archive/index.csv                              run_id, key, def, source, status, started_at, ended_at, archived_at
```

- **When.** At start, before any worker starts, then daily. A run moves once it is older than `run_retention_days` (by its last write), has finished (`run.json` says so, or the journal ends with `RUN_END`), is not in flight, is not a run of an open issue, and is not a schedule's last run ([configuration](configuration.md)). A move that moved something is one Activity entry, such as "archived 1,800 runs older than 14 days, 3.1 GB". Each worker logs how long it took from launch to ready.
- **How.** Only run directories directly inside a date directory of the runs directory move; symlinks are never followed or moved. Within one filesystem a run is renamed. Across filesystems it is copied, the copy's file list and sizes are compared with the run's, and only then is the run removed; a copy that differs is dropped and the run stays. A missing runs directory, or a run that vanishes mid-move, is skipped.
- **The cap.** Over `run_archive_max_gb` the oldest day directory is compressed into one `tar.gz` (a day compressed before is unpacked and packed again with its new runs), until the archive is under the cap. Only with `run_archive_delete`, and only once every day is compressed, does the oldest day go. Without a cap the archive is never walked.
- **Reading.** The run view, the API and links look a run up in the runs directory, then in the archive (by key, or by run id through `index.csv`), and mark it `"archived"`. A run of a compressed day is unpacked on demand into `state/archive-open`, a cache cleared on every pass, so the same readers serve it. An id found nowhere is a plain not found.
- **Who reads it.** The control plane is its only writer. Agents read it at `/archive` in the container, mounted read-only ([isolation](isolation.md)).
- **What jaiph would need.** `jaiph serve` cannot limit what it reads at start: it walks every date directory, reads each run's `run.json` or journal, and checks each journal's integrity chain. `JAIPH_SERVE_RETAIN_RUNS` and `JAIPH_SERVE_RETAIN_AGE_SEC` only drop finished runs from memory afterwards. To make the archive unnecessary for start time, jaiph would need a bound applied while it scans: skip date directories older than a cutoff by their name (for example `JAIPH_SERVE_RETAIN_AGE_SEC`, or a new start-only setting), or scan newest first and stop after `JAIPH_SERVE_RETAIN_RUNS` finished runs, before opening any journal.

## Schema version

`version.json` sits in the state directory beside `ledger/`. A ledger path that is not named `ledger` keeps the same file inside that directory. What the fields mean, when start migrates, the backups, and the sentences that refuse to start are on [Updating the factory](updating.md). A workflow upgrade that cannot be built does not fail its migration ([Updating](updating.md#migrations)). Rewriting factory.json keys, and opening a workflow-upgrade issue, are migrations ([Updating](updating.md#migrations)). The Flows page notice is still computed when that page is read.

## Finding a run by its id

An agent's `jaiph run` inside a run can write a journal under that run's id, beside it in the runs directory. So the factory reads the run it dispatched, never just the newest directory with the id:

- **The kept directory.** Once the worker reports a run's directory (`run_dir`), it is kept on the run's entry in `state.json` as `key`, such as `2026-11-14~14-09-28-factory.jh`. Settling (the patch it reads), the watchdog and Dr. Watson read that directory. An entry without it falls back to the lookup by id.
- **The lookup by id** (`RunsReader.keyForRunId`), used there and by the run views and the API: of the directories here and in the archive that carry the id, the one whose `RUN_START` source is `factory.jh` and whose def is the dispatched def (any def when it is not known), else the one with the earliest `RUN_START`.
- **Agents** are told by the build prompt to try a workflow with `jaiph test`, or with `env -u JAIPH_RUN_ID JAIPH_RUNS_DIR=$(mktemp -d) jaiph run ...`, never a plain `jaiph run`.
- **What jaiph would need.** A prompt's agent inherits `JAIPH_RUNS_DIR` and `JAIPH_RUN_ID` from its run, and the factory cannot change them: both are reserved, so `--env` grants and a prompt's `use` keys cannot set them. For the factory to point an agent's own runs at a scratch directory with no inherited id, jaiph would need a setting for the environment of prompt subprocesses, such as an `agent.runs_dir` config key that also leaves `JAIPH_RUN_ID` unset.

## What is not in the ledger

- **Run output** is Jaiph's journal under `.jaiph/runs`, written by the workers; older runs are in [the run archive](#the-run-archive). A ship run's journal is under `state/ship-runs` instead ([configuration](configuration.md)).
- **Workflows, skills and behaviour** are versioned files under `.jaiph/factory`.
- **Derived data** is not stored: the next issue id, which audit finding or tracker issue an issue came from, and the activity feed are all computed from the files above. The search index is the one exception, a cache that is rebuilt when it is missing.

## Moving a ledger between backends

`kept-in.json` in the ledger's folder says which backend holds the ledger: `files`, `sqlite` or `postgres` (with its schema). With no such file it is files (or SQLite, when a `ledger.db` is there). Unset, `FACTORY_LEDGER` follows it; set to another backend, the factory refuses to start rather than open a stale or empty copy.

```
jaiph-factory ledger                       # where it is kept
jaiph-factory ledger move --to sqlite      # or files, or postgres
jaiph-factory ledger set-aside             # the old copies a move left
jaiph-factory ledger set-aside --remove <name>
```

Stop the factory first. A move refuses a ledger a process has open (`in-use.json`, written by the process that opens the ledger and removed when it exits; one whose process is gone is ignored), and a Postgres schema a factory is still connected to, from any machine. A move copies the issues, the three logs in their order, the machine state, the patches and the attachments, reads the copy back and compares it with the source, and only then rewrites `kept-in.json`. Then the copy it was moved from is set aside, so the folder holds one ledger and nothing reads a stale one: files and `ledger.db` go to `set-aside/` beside the ledger, and a Postgres schema is renamed to `<schema>_moved_<time>`. Anything the target already held (a `ledger.db` from a failed move, a schema of the same name) is set aside the same way first, as `…before…`. Nothing is deleted on its own: `jaiph-factory ledger` says how many copies are set aside, `ledger set-aside` lists them with their sizes, and `--remove <name>` deletes one (a folder, or a schema dropped) once the ledger where it is now is trusted. A move that fails part way leaves `kept-in.json` naming the source. Postgres needs `FACTORY_LEDGER_URL`, and `FACTORY_LEDGER_SCHEMA` if one was set. The ledger must be at the current schema: start the factory once after an update, then move it.

The first start with `FACTORY_LEDGER=sqlite` or `postgres` on a ledger of files that has no `kept-in.json` reads it in, attachments included, records the database, and sets the files aside as `<time>-files-read-in`.

## Editing by hand

This is for a ledger kept in files. Stop the factory first: it keeps the ledger in memory and writes whole files. Then any tool works. To move an issue, change `state` in its header and add a row to `history.csv`. Leave `search-index.json` alone: the next search reads the edited files again.
