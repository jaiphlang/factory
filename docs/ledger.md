# The ledger

**Summary.** The factory's only database is a folder of open files: one Markdown file per issue, three append-only CSV logs, the patches, one small JSON file of machine state, and a search index derived from the issue files. This page is the owner of that layout, of the file formats, and of how search reads them.

The ledger lives in `.jaiph/factory/state/ledger` (or `$FACTORY_STATE/ledger`). The state directory ignores itself, so it never shows in `git status`. The control plane is the only writer. Agents never see the folder: in Docker isolation it is not mounted.

```
issues/I-0007.md       one issue: header fields, request, plan, conversation
history.csv            every state change of every issue (append-only)
runs.csv               every run started for an issue, and how it ended (append-only)
dispatch.csv           every run the factory started, and control events (append-only)
patches/I-0007.patch   the issue's current patch
attachments/           images issues refer to, named by a hash of their content
state.json             settings changed in the UI, runs in flight, last readings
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
risk: 2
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
- **Priority.** `priority` is `"high"`, `"medium"` or `"low"`. A file written before priorities existed has none and reads as medium. What it decides is in [the pipeline](pipeline.md#priority).
- **Links.** `parent` is the request triage split this issue from, `children` where a split request went, `after` the issue this one waits for, `untrusted` the untrusted request that was folded in or referenced, and `delegated` the child factory and child issue id an issue was delegated to, with that issue's last known state. `form` holds the checked fields of a question triage asked with a form ([the pipeline](pipeline.md#questions-with-a-form)), or null.
- **Images.** Text refers to an image with an ordinary Markdown image whose target is `attachments/<hash>.png`. Only PNG, JPEG, GIF and WebP are kept, judged by their content, up to 10 MB each.
- **Forgery.** A line of free text that looks like one of these markers is written with a leading backslash, so no request or agent answer can add a section.

## The logs

All three are CSV with a header row and RFC 4180 quoting, so a multi-line note is still one record.

| File | Columns | A row is written when |
|---|---|---|
| `history.csv` | `at, issue, from, to, by, note` | an issue changes state |
| `runs.csv` | `at, issue, run_id, def, status` | a run starts, and again when its status changes; the last row for a `run_id` wins |
| `dispatch.csv` | `at, kind, def, run_id, issue, stage, schedule, connector, by, note` | the factory starts any run (`kind` is `run` for agent work, `system` for scripts) or is paused or resumed (`control`), or starts or stops a child factory (`child`); `connector` is filled only in rows older factories wrote; a run's `note` is its label, such as `merge (check only)`, shown on the issue's run |

The daily budget counts the `run` rows of the last 24 hours in `dispatch.csv`.

## The search index

The palette's issue search (`GET /api/search?q=`) reads `search-index.json`, not the issues. The issue files stay the only source of truth: the index is derived from them, never edited by hand, and safe to delete.

- **What it holds.** Each issue's id and title, and a map from lowercase whole words (letters, digits and `_`) to issue ids. The words come from the issue's id, title, summary, request, plan, question, requested changes and conversation; not its error, patch, attachments or runs.
- **Keeping it current.** Saving an issue updates the index in memory, and the file is written once a burst of saves is over (about a second). If that fails, the issue is still saved, and search goes on from the index in memory. Each entry carries the size and modification time of the issue file it was read from. The first search after a start compares them with the issue files and reads again, one file at a time, every file that is new or changed, including one edited while the factory was stopped; later searches rely on the saves. A missing, unreadable or outdated index is rebuilt the same way, and so is one deleted while the factory runs.
- **A query** is literal text. Id and title match as the palette matches commands (letters in order, case-insensitive), and those issues come first. Otherwise every word of the query must appear as a whole word: `tokeniz` does not find `tokenizer`. There is no stemming.
- **The answer** is at most eight issues: id, title, and for an issue that matched outside its title, a line of text around the first matching word. Up to three of the eight are kept for those, so loose title matches on a large ledger do not hide them. Search opens only the files of the issues it returns with that line.

## What is not in the ledger

- **Run output** is Jaiph's journal under `.jaiph/runs`, written by the workers.
- **Workflows, skills and behaviour** are versioned files under `.jaiph/factory`.
- **Derived data** is not stored: the next issue id, which audit finding or tracker issue an issue came from, and the activity feed are all computed from the files above. The search index is the one exception, a cache that is rebuilt when it is missing.

## Editing by hand

Stop the factory first: it keeps the ledger in memory and writes whole files. Then any tool works. To move an issue, change `state` in its header and add a row to `history.csv`. Leave `search-index.json` alone: the next search reads the edited files again.
