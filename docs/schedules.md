# Schedules

**Summary.** A schedule starts one action on a cron clock: a flow (a def of the served workflows, with its arguments) or a shell command. Schedules live in `factory.json`; the control API adds, changes and removes them as commits to that file. This page is the owner of the schedule keys, their API, and where a command runs.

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

## The API

Each write is validated as a whole file and committed to `.jaiph/factory/factory.json` in the factory's clone through the save path, then loaded at once (see [configuration](configuration.md)). A write answers `202` with the save's `run_id` (follow it at `GET /api/files/saves/<run_id>`), or `200` when the file does not change. Like every write, it needs the token when one is set.

| Call | Does |
|---|---|
| `GET /api/schedules` | Lists the schedules with their next run, last run, and whether one is running; also `flows` (the schedulable defs with their `params`) and `commands` (whether `run_command` exists). |
| `POST /api/schedules` | Adds one: `{id, title, cron, def, args}` or `{id, title, cron, command}`, and optionally `enabled`. |
| `POST /api/schedules/<id>` | Changes the fields it names, `id` among them. Naming only `def` or only `command` switches the action and drops the other; `""` or `null` clears a field. A rename keeps the last run. |
| `POST /api/schedules/<id>/delete` | Removes it. |
| `POST /api/schedules/<id>/run` | Starts it now. |

A change is refused with a message, and the file stays as it was, when the result is invalid: a bad cron, a duplicate id, an unknown field, both or neither of `def` and `command`, a `def` the served workflows do not export, an argument the def does not take, or a def that runs on the host worker (`sync`, `land`, `save_files`, the connectors and the others in `HOST_DEFS`). These answer `409`; an unknown schedule answers `404`. A running schedule cannot be renamed or removed until its run ends.

## The Schedules page

The page lists the schedules and edits them through the API above: **New schedule**, and per row **Edit** and **Delete** (with a confirm). The form takes a title, an id (set at creation, then renamed through Edit), the action and the timing.

- **Action.** Flow: a dropdown of the `flows` the API offers, and one field per parameter of the chosen flow. Command: a text field, with a note that it runs in the worker sandbox.
- **Timing.** A cron builder with presets (hourly, daily, weekdays, weekly, monthly), a time picker, day-of-week toggles and an Advanced field holding the raw cron, kept in sync. Under it: a plain-English description and the next run times. A cron the presets cannot express opens in the raw field only.
- A refusal from the server shows under the form, with the message the API gave. The form stays as typed.

The builder is `web/lib/cron.js` (no dependency); it handles the common shapes and leaves the rest to the raw field.
