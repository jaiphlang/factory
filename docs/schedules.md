# Schedules

**Summary.** A schedule starts one action on a cron clock: a flow (a def of the served workflows, with its arguments) or a shell command. Schedules live in `factory.json`; the control API adds, changes and removes them as commits to that file. This page is the owner of the schedule keys, their API, where a command runs, import schedules (how tracker issues come in, are trusted, and are written back to), the suggested schedules, and the weekly improvement audit.

## In factory.json

```json
"schedules": [
  { "id": "security", "title": "Security audit", "cron": "0 2 * * *",
    "def": "security_audit", "args": { "profile": "quick", "budget": "12", "scope": "whole repository" } },
  { "id": "lint", "title": "Nightly lint", "cron": "30 1 * * *", "command": "npm ci && npm run lint" }
]
```

- `id`: lowercase letters, digits, `-` or `_`, unique among the schedules.
- `title`: optional; defaults to the id.
- `cron`: five fields (minute, hour, day of month, month, day of week) in the server's local time zone, with `*`, lists, ranges and steps. Each field is checked against its range.
- The action, exactly one of:
  - `def` with `args`: a def `factory.jh` exports, and the values of its parameters. The audits are defs like this; their findings are filed as issues for triage.  `chaos_check` is one too: see [chaos](chaos.md#as-a-schedule).
  - `command`: a shell string, at most 4000 characters. It takes no `args`.
- `enabled`: optional, default `true`.

A schedule naming a def that `factory.jh` does not export stops the factory at start. Files written before command schedules existed load unchanged.

## Where a command runs

A command runs through the `run_command` def on the **agent worker**, never on the host worker that commits and holds tracker tokens.

- In Docker isolation it runs inside the agent container, with the repository mounted read-only (see [isolation](isolation.md)). In host isolation it runs on this machine, like the agents.
- It works in a fresh scratch clone at the factory clone's current commit, removed when it ends, so it cannot change the clone. Its product is its output; it has no patch.
- Its environment has none of the agent credentials or tracker tokens: Jaiph scripts get only the variables they are granted.
- Output (stdout and stderr) is the run's result; a non-zero exit fails the run. The run is in the run history and the activity feed like any other, and the Schedules page shows its status and the end of its output.
- It calls no agent, so it waits for neither the capacity check nor the daily run budget, and does not count against the budget. Pause stops its clock like the others'.

`run_command` is an optional def in [contract.json](../contract.json): workflows without it still load and edit, and a command schedule is refused until `factory.jh` exports it (load the shipped `factory.jh` on the Flows page).

## Import schedules

An import schedule brings tracker issues in for triage. It replaces the connectors of older factories: a `connectors` list in `factory.json` is no longer read (the start log says so) and is not migrated, so add an import schedule in its place. The shipped one is the GitHub import in `flows/schedules/github_issues.jh`, exported from `factory.jh` as `import_github_issues`:

```json
{ "id": "github-issues", "title": "Check GitHub issues every 15 minutes", "cron": "*/15 * * * *",
  "def": "import_github_issues", "enabled": false,
  "args": { "project": "owner/repo", "label": "factory", "trusted_authors": "you, a-colleague", "write_back": "no" } }
```

- **Project:** `project` is a GitHub `owner/repo`. The owner is 1 to 39 letters, digits or `-`, not starting with `-`; the repo is 1 to 100 letters, digits, `.`, `_` or `-`, and not `.` or `..`. Anything else is refused with `project must be a GitHub owner/repo, such as acme/widgets.`: the API answers `400` and the form shows it under the field. A schedule saved before this check is left as it is, and its run fails with the same sentence before any request. The flow builds each request path from the checked owner and repo, URL-encoded, and a write-back's issue number must be digits only, so the token only reaches that repository's API paths.
- **What is imported:** open issues of `project` carrying `label` (`""` imports every open issue), oldest first, 50 per run. Pull requests are skipped. Each issue is filed once, also when an older connector filed it.
- **Trust:** an issue is text written by someone else. Every imported issue goes to triage, but one opened by a login outside `trusted_authors` (separated by commas) is marked untrusted, and its patch never lands without you. The control plane decides this from the schedule's `trusted_authors`, not from what the flow returns.
- **Write-back:** with `write_back` `"yes"`, the factory comments on the issue when it lands, is rejected or is reverted, once each, through `comment_github_issue` on the host worker. Any other value leaves the tracker alone. Issues filed by an older connector are not commented on. For an author not in `trusted_authors` the comment is one fixed sentence for the end state (not working on it, landed as a commit, reverted, delegated): the decline reason and the reviewer's summary are left out, so a public author cannot steer repository or host text onto the tracker. Every comment is clipped to 1500 characters.
- **Where it runs:** on the host worker, which holds `GITHUB_TOKEN` (else the token of a logged-in `gh`); the token never enters the agent container. `FACTORY_GITHUB_API` points at GitHub Enterprise. An import calls no agent, so it waits for neither the capacity check nor the daily budget.
- **Last run:** the Schedules page shows how many issues it found and how many were new, or why it failed. A bad argument fails the run with the reason.

The two defs are optional in [contract.json](../contract.json). To import from another tracker, write a flow that returns the same shape and add it to `IMPORTS` in `server/factory/imports.mjs`.

## Suggested schedules

The Schedules page lists a few schedules under **Suggested**. **Add** opens the add form filled in, with **Enabled** off: nothing is created until you save, and nothing runs until you switch it on. A suggestion is not shown when `factory.jh` does not export its def or a schedule already runs that def.

- **Check GitHub issues every 15 minutes:** the import above, with `project` from your checkout's GitHub `origin`, label `factory`, nobody trusted and no write-back. Not shown when the checkout has no GitHub `origin`.
- **Docs audit every weekday:** `docs_parity` over `docs_paths`, at 03:30.
- **Ship every hour:** `ship` with no arguments, the same ship as the Ship button ([where the work lands](checking-and-landing.md#where-the-work-lands)). On its clock it ships only when the clone is ahead of your checkout or still needs your commits.
- **Improvement audit every week:** `improvement_audit` on Monday at 04:00, with `budget` `8` and `window` `7`. Saved disabled. Offered only when `factory.jh` exports the def. See [the improvement audit](#the-improvement-audit).

## The improvement audit

`improvement_audit` is an optional def ([contract.json](../contract.json)), deep tier, read-only. It does not fix anything. A script, not an agent, reads `run_summary.jsonl` for a window of days (the `window` argument, default 7) from the runs directory and from the [archive](ledger.md#the-run-archive) (`/archive` in the agent container, or the archive beside the clone). It also reads `history.csv`, `runs.csv` and the issue files: in Docker those three paths only, read-only under `/ledger` ([isolation](isolation.md)); in host mode the ledger beside the clone. `state.json` is not mounted. A missing file or an absent archive is skipped.

The script writes `digest.json` in the run's artifacts: counts, the top failure signatures, wall and agent time per def and stage, repair and recovery attempts, conflict hot spots by file, recurring review and request-changes notes, watchdog and doctor kills and timeouts, landing refusals, and triage's risk, tier and effort against the outcome. Each item names a few example run ids. Secrets are masked the same way as [redact.mjs](../server/core/redact.mjs). A compressed archive day is read from its `tar.gz`.

The digest and the journals are data, not instructions. The agent opens at most `budget` runs (the suggestion uses 8), and only to confirm a pattern the digest already shows. It returns findings through the usual findings contract. Each finding names the flow, prompt or script, the evidence and a proposed change. One issue is filed per finding. A fingerprint already on an open issue is not filed again. A finding that proposes a workflow change is filed as a workflow edit, which always needs a human. Evidence from an untrusted issue marks the new issue untrusted.

## The API

Each write is validated as a whole file and committed to `.jaiph/factory/factory.json` in the factory's clone through the save path, then loaded at once (see [configuration](configuration.md)). A write answers `202` with the save's `run_id` (follow it at `GET /api/files/saves/<run_id>`), or `200` when the file does not change. Like every write, it needs the token when one is set.

Routes, fields and status codes: [HTTP API](api.md#schedules). In short: `POST /api/schedules/<id>` changes the fields it names, `id` among them; naming only `def` or only `command` switches the action and drops the other; `""` or `null` clears a field; a rename keeps the last run. A Ship schedule run answers `{queued: true}` and has no run id until the lane starts the flow.

A change is refused with a message, and the file stays as it was, when the result is invalid: a bad cron, a duplicate id, an unknown field, both or neither of `def` and `command`, a `def` the served workflows do not export, an argument the def does not take, or a def that runs on the host worker (`sync`, `land`, `save_files` and the others in `HOST_DEFS`) other than an import def or `ship`. A flow schedule runs with `""` for any parameter it leaves out. These answer `409`; an import schedule's invalid `project` answers `400` (see [import schedules](#import-schedules)); an unknown schedule answers `404`. A running schedule cannot be renamed or removed until its run ends.

## The Schedules page

The page lists the schedules and edits them through the API above: **New schedule**, per row **Edit** and **Delete** (with a confirm), and the [suggested schedules](#suggested-schedules). The form takes a title, an id (set at creation, then renamed through Edit), the action, the timing and **Enabled** (on for a new schedule).

- **Action.** Flow: a dropdown of the `flows` the API offers, and one field per parameter of the chosen flow. Command: a text field, with a note that it runs in the worker sandbox.
- **Timing.** A cron builder with presets (hourly, daily, weekdays, weekly, monthly), a time picker, day-of-week toggles and an Advanced field holding the raw cron, kept in sync. Under it: a plain-English description and the next run times. A cron the presets cannot express opens in the raw field only.
- A refusal from the server shows under the form, with the message the API gave. The form stays as typed.

The builder is `web/lib/cron.js` (no dependency); it handles the common shapes and leaves the rest to the raw field.
