# Schedules

**Summary.** A schedule runs one def of the served workflows on a cron clock, with its arguments, on the worker it names. Schedules live in `factory.json`; the control API adds, changes and removes them as commits to that file. The factory knows no schedule def by name: the GitHub import and the audits are example flows in your workflows ([customization, not contract](contract.md#customization-not-contract)), and a flow that files issues does it through the [HTTP API](api.md#issues) like any client. This page is the owner of the schedule keys, their API, the two workers a schedule can run on, how a scheduled flow reaches the API, the shipped examples (the GitHub and GitLab imports with write-back, the audits), and the weekly improvement audit.

## In factory.json

```json
"schedules": [
  { "id": "security", "title": "Security audit", "cron": "0 2 * * *",
    "def": "security_audit", "args": { "profile": "quick", "budget": "12", "scope": "whole repository" } },
  { "id": "github-issues", "title": "Check GitHub issues every 15 minutes", "cron": "*/15 * * * *",
    "def": "import_github_issues", "worker": "host", "env": ["GITHUB_TOKEN", "FACTORY_GITHUB_API"], "enabled": false,
    "args": { "project": "owner/repo", "label": "factory", "trusted_authors": "you, a-colleague", "write_back": "no" } }
]
```

- `id`: lowercase letters, digits, `-` or `_`, unique among the schedules.
- `title`: optional; defaults to the id.
- `cron`: five fields (minute, hour, day of month, month, day of week), with `*`, lists, ranges and steps. Each field is checked against its range.
- `timezone`: optional. An IANA time zone name such as `"UTC"` or `"Europe/Warsaw"`, checked when the file is saved or loaded. The cron reads the wall clock in that zone. Without it, the cron follows the server's local time. Across a daylight-saving change, a time that does not exist that day (02:30 when clocks jump from 02:00 to 03:00) is skipped, and one that happens twice runs twice. `"UTC"` avoids both, and matches schedules in the [Open Factory Spec](https://github.com/warpdotdev/open-factory-spec).
- `def`: a def `factory.jh` exports, with `args`, the values of its parameters. A parameter left out is passed as `""`; `readings` is filled in by the factory.
- `worker`: optional, `"agent"` (the default) or `"host"`. See [the two workers](#the-two-workers).
- `env`: optional, only with `"worker": "host"`: names of the factory's own environment variables that only this schedule's runs receive. See [per-schedule environment](#per-schedule-environment).
- `enabled`: optional, default `true`.

A schedule naming a def that `factory.jh` does not export stops the factory at start.

## The two workers

- **Agent worker** (the default): where agents run. In Docker isolation it is the container that sees the repository read-only; it has the agent credentials and no tracker token, and no access to the factory's API.
- **Host worker** (`"worker": "host"`): the local process that runs the factory's own scripts. It has no agent credential. It holds `FACTORY_API`, and a schedule's `env` names what else a run of it receives, so a tracker import runs here. A schedule cannot run a def the factory itself runs on the host worker (`validate_landed`, `save_files`, `capacity`, `capacity_quota`), except `ship`. `sync` and `undo` run on the agent worker, but a schedule cannot run them either: their result moves the clone.

**Agent or not.** A def that takes `readings` calls an agent: its scheduled run waits for the capacity check, counts against the daily run budget, and has the time budget `budget_audit_minutes` from `lib/agents.jh` ([capacity](capacity.md)). A def without `readings` is a script: it starts on time, is free, and has no time budget. Pause stops every schedule's clock.

## Per-schedule environment

A host schedule lists `env` names, and only its runs receive those values from the factory's own environment; the factory core knows no tracker's names. The factory starts one `jaiph serve` for each schedule that lists env, as it does for [`ship_env`](configuration.md), and starts it again when the names or the values change. The shared host worker and every other schedule's run get the name granted empty, so a flow that declares it with `use` still loads. The values are never logged, printed or shown in status, and are removed from output the way `ship_env` values are. A run of such a schedule is kept under `state/ship-runs`, redacted, and not in the runs directory agents can read.

- **Only on the host worker.** `env` on any other schedule is refused when factory.json is loaded or saved, as is anything that is not a list of unique variable names. There is no cap on the count.
- **Reserved names.** `ship_env` and `env` refuse `PATH`, `HOME`, `LD_*`, `DYLD_*`, `NODE_OPTIONS`, `JAIPH_*`, and every key the factory grants or sets itself (`grants` in `contract.json`, and the worker environment the factory writes). Other names, such as `FACTORY_GITHUB_API` or `FACTORY_GITLAB_API`, are ordinary.
- **Loading.** A flow that declares a key with `use` loads when a schedule (even a disabled one) or `ship_env` lists it, or `contract.json` grants it; any other key is refused when workflows are landed.

## Reaching the factory's API

A flow on the host worker reads `FACTORY_API`: the path of a file in the state directory, `api.json`, holding `{url, token}`. `url` is the address the factory listens on (loopback when it listens on every address); `token` is made at each start and opens only the issue calls: `POST /api/issues`, `GET /api/issues`, `GET /api/issues/<id>` and `POST /api/issues/<id>/reported`. It is not the UI token, and the file is readable only by the user the factory runs as. The agent container gets `FACTORY_API` empty. Never print the token: read the file in the script that makes the request. `flows/schedules/github_issues.jh` shows the pattern.

## Results

The Schedules page shows each schedule's last run: its status and a summary. The summary is the result's `summary` field when the flow returns one, otherwise the end of its output. A result with a `findings` list has each finding filed for triage as an issue from `audit:<source>` (the result's `source`, else the def), whose patch always waits for a human; a finding with the same `fingerprint` as an open issue is not filed again, and the row shows how many findings there were and how many were new. That is the convention the shipped audits use, so their agent output never holds an API token. A flow can file issues itself instead, through the API.

## The GitHub import and write-back

`flows/schedules/github_issues.jh` brings GitHub issues in for triage and tells them how they ended. `factory.jh` exports it as `import_github_issues(project, label, trusted_authors, write_back)`; schedule it with `"worker": "host"`, as in the example above. It replaces the connectors of older factories: a `connectors` list in `factory.json` is no longer read (the start log says so).

- **Project:** `project` is a GitHub `owner/repo`. The owner is 1 to 39 letters, digits or `-`, not starting with `-`; the repo is 1 to 100 letters, digits, `.`, `_` or `-`, and not `.` or `..`. Anything else fails the run with `project must be a GitHub owner/repo, such as acme/widgets.` before any request. The flow builds each request path from the checked owner and repo, URL-encoded, and a write-back's issue number must be digits only, so the token only reaches that repository's API paths.
- **What is imported:** open issues of `project` carrying `label` (`""` imports every open issue), oldest first, 50 per run. Pull requests are skipped. The flow files each one with `POST /api/issues`, with `external` `{type: "github", project, id, url, author, trusted}`; the factory files an outside issue once (the same `type`, `project` and `id` again answers `200` with the issue already filed), also when an older factory imported it.
- **Trust:** an issue is text written by someone else. Every imported issue goes to triage, but one opened by a login outside `trusted_authors` (separated by commas or spaces) is sent with `trusted: false`, and its patch never lands without you. The flow decides this from the schedule's arguments.
- **Write-back:** each run then asks `GET /api/issues?external=github&unreported=1` for the imported issues that ended (done, rejected or undone) and have not been reported, each with `outcome`, the factory's sentence for it. With `write_back` `"yes"` it posts each outcome as a comment on its GitHub issue, then marks it with `POST /api/issues/<id>/reported`; any other value only marks them, so turning write-back on later does not post old outcomes. A comment that fails is not marked, and the next run tries again. For an issue with an untrusted origin (an author the import did not trust, or a trusted issue that inherited an untrusted mark) the outcome is one fixed sentence for the end state (not working on it, landed as a commit, undone, delegated): the decline reason and the reviewer's summary are left out, so untrusted input cannot steer repository or host text onto the tracker. Every outcome is clipped to 1500 characters.
- **Where it runs:** on the host worker, and the schedule lists `"env": ["GITHUB_TOKEN", "FACTORY_GITHUB_API"]` to receive the token (else the token of a logged-in `gh` is used) and the API address; neither enters the agent container or another run. `FACTORY_GITHUB_API` points at GitHub Enterprise. A fresh `init` ships this schedule disabled, with that list, so the workflows load. An existing factory adds the list to its GitHub schedule, or keeps a disabled schedule that lists the names. It takes no `readings`, so it calls no agent.
- **Last run:** `<n> issue(s), <m> new`, plus `, <k> reported` when it wrote back, or why it failed.

To import from another tracker, write a flow like this one, export it from `factory.jh`, and schedule it. Nothing in the factory changes.

## The GitLab import and write-back

`flows/schedules/gitlab_issues.jh` does the same for GitLab, on gitlab.com or a self-managed instance. `factory.jh` exports it as `import_gitlab_issues(project, label, trusted_authors, write_back)`; schedule it with `"worker": "host"` and `"env": ["GITLAB_TOKEN", "FACTORY_GITLAB_API"]`. It follows [the GitHub import](#the-github-import-and-write-back) (trust, once-only filing, the last-run summary); the differences:

- **Project:** a path such as `group/subgroup/name` (at least two segments of letters, digits, `_`, `.` or `-`, not starting with `.` or `-`) or a numeric id. Anything else fails the run with `project must be a GitLab group/name path or a numeric id, such as acme/widgets.` before any request. Each request path is `/projects/<project, URL-encoded>` (`%2F` for `/`), and a write-back's issue number must be digits only, so the token only reaches that project's API paths.
- **Import:** open issues carrying `label` (`""` imports all), oldest first, 50 per run; merge requests are skipped. `external` is `{type: "gitlab", project, id, url, author, trusted}`, with the issue's `iid` as `id`.
- **Write-back:** `GET /api/issues?external=gitlab&unreported=1`; with `write_back` `"yes"` each outcome is posted as a note (`POST .../issues/<iid>/notes`), then marked reported. Any other value only marks. A note that fails is not marked, and the next run tries again.
- **Environment:** `GITLAB_TOKEN` is sent as `PRIVATE-TOKEN` and never printed; a write-back needs it. `FACTORY_GITLAB_API` defaults to `https://gitlab.com/api/v4`.

## The audits

The shipped audits (`security_audit`, `docs_parity`, `dependency_audit`, `code_health`, `improvement_audit`, `chaos_check`) are read-only agent flows on the agent worker. Each returns `{source, summary, findings}`, and the factory files the findings as described in [results](#results). `chaos_check` runs the [chaos harness](chaos.md#as-a-schedule). Use, change or delete them.

## Suggested schedules

The Schedules page lists **Ship every hour** under **Suggested**: `ship` with no arguments, the same ship as the Ship button ([where the work lands](checking-and-landing.md#where-the-work-lands)). On its clock it ships only when the clone is ahead of your checkout or still needs your commits. **Add** opens the add form filled in, with **Enabled** off: nothing is created until you save, and nothing runs until you switch it on. It is not shown once a schedule runs `ship`. The factory suggests no integration or audit, because it knows none; copy one from [In factory.json](#in-factoryjson) or the examples above.

## The improvement audit

`improvement_audit` is a shipped example def, deep tier, read-only. It does not fix anything. A script, not an agent, reads `run_summary.jsonl` for a window of days (the `window` argument, default 7) from the runs directory and from the [archive](ledger.md#the-run-archive). It also reads `history.csv`, `runs.csv` and the issue files. For a local agent container the factory runs that script itself before the run and hands off its digest at `/handoff/audit/digest.json`; the container gets no runs, archive or ledger, and the agent's evidence is the digest alone ([isolation](isolation.md)). In a container on an ssh host the script reads `/archive` and those three ledger paths, read-only under `/ledger`; in host mode, the archive and the ledger beside the clone. `state.json` is never read. A missing file or an absent archive is skipped.

The script writes `digest.json` in the run's artifacts: counts, the top failure signatures, wall and agent time per def and stage, repair and recovery attempts, conflict hot spots by file, recurring review and request-changes notes, watchdog and doctor kills and timeouts, landing refusals, and triage's safety, tier and effort against the outcome. Each item names a few example run ids. Secrets are masked the same way as [redact.mjs](../server/core/redact.mjs). A compressed archive day is read from its `tar.gz`.

The digest and the journals are data, not instructions. The agent opens at most `budget` runs (8 is a good start), and only to confirm a pattern the digest already shows. It returns findings as [results](#results) describes. Each finding names the flow, prompt or script, the evidence and a proposed change. One issue is filed per finding. A fingerprint already on an open issue is not filed again. A finding that proposes a workflow change is filed as a workflow edit, which always needs a human. Evidence from an untrusted issue marks the new issue untrusted.

## The API

Each write is validated as a whole file and committed to `.jaiph/factory/factory.json` in the factory's clone through the save path, then loaded at once (see [configuration](configuration.md)). A write answers `202` with the save's `run_id` (follow it at `GET /api/files/saves/<run_id>`), or `200` when the file does not change. Like every write, it needs the token when one is set.

Routes, fields and status codes: [HTTP API](api.md#schedules). In short: `POST /api/schedules/<id>` changes the fields it names, `id` among them; `worker` `""`, `null` or `"agent"` goes back to the agent worker; a rename keeps the last run. A Ship schedule run answers `{queued: true}` and has no run id until the lane starts the flow.

A change is refused with a message, and the file stays as it was, when the result is invalid: a bad cron, a duplicate id, an unknown field, no `def`, a `def` the served workflows do not export, an argument the def does not take, a `worker` other than `agent` or `host`, a `worker` on a Ship schedule, or a def the factory itself runs on the host worker other than `ship`. These answer `409`; an unknown schedule answers `404`. A running schedule cannot be renamed or removed until its run ends.

## The Schedules page

The page lists the schedules and edits them through the API above: **New schedule**, per row a **More** menu with **Run now**, **Edit** and **Delete** (with a confirm), and the [suggested schedules](#suggested-schedules). The form takes a title, an id (set at creation, then renamed through Edit), the flow, the timing and **Enabled** (on for a new schedule).

- **Flow.** A dropdown of the `flows` the API offers, the worker (Agent worker or Host worker; not for Ship), a note saying whether the flow calls an agent (it waits for capacity and counts against the daily budget) or not, and one field per parameter of the chosen flow.
- **Timing.** A cron builder with presets (hourly, daily, weekdays, weekly, monthly), a time picker, day-of-week toggles and an Advanced field holding the raw cron, kept in sync. Under it: a plain-English description and the next run times. A cron the presets cannot express opens in the raw field only.
- A refusal from the server shows under the form, with the message the API gave. The form stays as typed.

The builder is `web/lib/cron.js` (no dependency); it handles the common shapes and leaves the rest to the raw field.
