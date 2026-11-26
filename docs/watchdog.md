# The watchdog

**Summary.** A deterministic check at the end of every tick that notices stuck runs, orphaned issues and repeating errors, fixes what it can with no agent, reports the rest as typed symptoms, and hands a hung run to an agent doctor in the sandbox.

At the end of every tick, also while paused or after a failed tick, `server/factory/watchdog.mjs` looks for stuck work, with no agent. It fixes what it can; each fix is one sentence in Activity and on the issue, by `watchdog`:

- **An issue in flight with no run** (triaging, building, reviewing, merging or landing for a minute with no run in flight) goes back where its stage starts, with a history note. A landing goes to Needs attention instead: it may have committed. A run the worker no longer knows is already sent back in line when it settles (see [the pipeline](pipeline.md)).
- **A run whose worker is gone** (a replaced agent container that exited and could not restart) is cleared, and its issue goes back in line.
- **A worker that exited and whose own restart failed** is started again, at most once a minute.

Fixes on an issue count (`interventions` on the issue) until one of its runs succeeds or you retry it. The third goes to Needs attention instead of another fix.

What needs a diagnosis becomes a typed symptom, said once in Activity and on its issue, and listed in `/api/status` as `symptoms` (`type`, the run and issue, a sentence, `since`, and for a run the tail of its journal): `stalled`, a run that shows no sign of life for [`policy.stall_minutes`](configuration.md) (default 60; see [how liveness is judged](#how-liveness-is-judged)); `overtime`, a run past its stage's limit (triage 30 minutes, build 180, agent review 60, merge 60, landing 20); `worker_down`, a worker that still does not start; `queue_idle` and `lane_idle`, work waiting with nothing running for `stall_minutes` and no known reason (paused, a tick error, [`idle`](pipeline.md#where-a-human-decides)); `tick_error`, the same tick error for five minutes, which also has its one issue. A `stalled` or `overtime` run of an issue goes to [the doctor](#the-doctor); the other symptoms are only reported.

## How liveness is judged

A run's output is what its prompt and script steps write to their captures in the run's directory (`000003-prompt__prompt.out` and the like; a def's own capture only repeats them and is left out). It counts as printed when its size changed since the watchdog's last look, or, at the first look, by the files' times. jaiph's heartbeat (a `LOGWARN` such as `prompt claude: no new output for 183s`) is not an event: it comes every few minutes while an agent prints nothing, and its seconds are the agent's own silence.

- **While an agent is at work** (between the journal's `PROMPT_START` and `PROMPT_END`), the journal is quiet however busy the agent is, so the time since its last event is not measured. The run is `stalled` only when it has printed nothing for `stall_minutes`, or when a heartbeat newer than its last output reports `stall_minutes` or more of silence: "The agent of build run 3f2a9c1e has printed nothing for 60 minutes." An agent that keeps printing is never flagged, however long it works (up to its stage's limit).
- **Outside a prompt**, the run is `stalled` when its journal has had no new event for `stall_minutes`, counting from its last event other than a heartbeat; a heartbeat whose seconds grow counts as the stall too.
- **While its check waits for a [check slot](pipeline.md#what-runs-at-once)**, the run counts as printing, so it is never `stalled` and the doctor leaves it alone; its silence counts from the last look that saw it waiting.

## When the machine sleeps

On a laptop the factory stops while the machine sleeps, and its runs' journals look silent for as long. Each tick hands the watchdog the wall time and a monotonic reading (`server/factory/pause.mjs`). A gap between two ticks of more than three tick intervals, and at least two minutes, is a pause; a slow tick under that is not. Its length is the part of the gap the monotonic clock did not count (it stands still while macOS sleeps, and when the wall clock jumps), or the whole wall gap where it ran on.

A pause is said once in Activity: "The machine was asleep or paused for 60 minutes, so the watchdog leaves that time out of its stall checks and resumes them in 5 minutes." Then no `stalled`, `overtime`, `queue_idle` or `lane_idle` symptom is raised until [`policy.pause_grace_minutes`](configuration.md) (default 5) have passed. A run's silence counts again from the end of that grace period, so the silence a symptom reports never overlaps a pause, and the doctor never gets a run for the machine's sleep; jaiph's heartbeats from before then are no evidence either. A run that is still silent `stall_minutes` after the grace period is flagged as usual. Stage time limits and the watchdog's other timers move on by the pause. `/api/status` lists the last pause since the start as `pause` (`start`, `minutes`, `grace_end`), or null: pauses are kept in memory only.

## The doctor

After each pass, a `stalled` or `overtime` agent run of an issue goes once to the optional `doctor` def (`server/factory/doctor.mjs`, `flows/doctor.jh`), with the symptom's sentence, the run's id and def, its issue and the tail of its journal. It runs on the agent worker, where the run runs:

1. A script gathers the facts: the run's processes and the state of its scratch clone (`$FACTORY_SCRATCH/<prefix>-<issue>`, for example `/scratch/build-I-0042`: whether it exists, git can read it, something works in it, and how old a `.git/index.lock` is). A process is the run's when its environment (`JAIPH_RUN_ID`) or command line (the run's runner) names the run, when it works in that clone, or when it descends from one that does. jaiph's own processes (`jaiph serve` and the run's runner), process 1 and the doctor's own are never listed. Processes are read from `/proc` in the agent container and on a Linux host. On a macOS host under `--isolation host` they come from `ps -axo` with working directories from `lsof`; environments cannot be read there, so the run's runner and what descends from it, and what works in the clone, are the run's. When neither source lists any process, the doctor says "The doctor cannot inspect processes on this host (no /proc, and ps listed none); cancelling the run instead" and the run is cancelled instead of a kill, a cleanup or `none`.
2. An agent on the quick tier, with no tools and no credential beyond what other agent defs get, reads the facts as data and picks one action, with a diagnosis in one sentence.
3. The script carries out a kill or a cleanup itself, after gathering the facts again: `killed` sends SIGTERM, then SIGKILL after five seconds, only to processes of the run the agent named; `cleaned` removes the clone's `.git/index.lock` when no git process of the run is alive, and removes the clone only when git cannot read it and no process works in it. Immediately before either, the script looks at the run's captures again (the files [liveness](#how-liveness-is-judged) reads) and compares their size and time to a snapshot taken when it gathered the facts: if they grew, nothing is killed or removed, and the result is `none` with "The agent produced output while the doctor was checking." A missing snapshot or capture does not stop a kill. When nothing was done, the action becomes `none`. The factory's clone is never written.

Before the doctor is called, and before a run whose fixes are used up is cancelled, the control plane looks at the run's output once more (`server/factory/liveness.mjs`): a run that printed anything in the last two minutes is left running, with one sentence per run, "The doctor looked at build run 3f2a9c1e and left it running: the agent is producing output.", and no fix is counted. A process that waits with no children is not, by that alone, hung: the doctor's agent is told so.

The control plane then acts on the result, `{diagnosis, action, details}`:

| Action | What happens |
|---|---|
| `killed`, `cleaned` | The run is cancelled, and its stage starts again, unless its capture grew between the doctor's call and the moment before the kill (the size the script read, against the size when the doctor was called): then it is left running, as `none`. The kill's own output never counts. |
| `cancel_run` | The run is cancelled, and the issue goes to Needs attention with the diagnosis. A run that printed while the doctor worked is left running instead, as `none`. |
| `open_issue` | The same, and one issue (`doctor:<def>`) is filed with the diagnosis; while it is open, later findings for that def are added to it. |
| `restart_worker` | The worker that runs it restarts; its runs go back in line as interrupted. |
| `none` | The run is left alone. |

Each outcome is one sentence by `doctor`, in Activity and on the issue: "The doctor killed a hung process of build run 3f2a9c1e, so the build starts again (fix 1 of 2): the test runner waits on stdin." A doctor call is one of the issue's fixes: when two are used up, the next stall sends the issue to Needs attention with the doctor's last finding and cancels its run, with no doctor. The silence a symptom reports never overlaps a pause of the machine, and the doctor checks that again before it is called.

The doctor is an agent run: it counts against [`policy.max_runs_per_day`](configuration.md) and is not called when the budget is spent, the factory is paused, or the agent worker is down. It is short work, so it takes the slot builds, reviews and merges always leave free ([Pipeline](pipeline.md#what-runs-at-once)); when the worker is full anyway, the next pass tries again. A doctor run is stopped after ten minutes. Workflows without the `doctor` def get the one note for a missing def, and stalls are only reported.

## Health

Settings has a Health section with what the watchdog flags now, the last five interventions by the watchdog and the doctor (the same sentences as in Activity), and why nothing is running when that is the case. A banner on every page names the issue and what was done for the newest intervention, for an hour. `/api/status` carries it as `health`: `findings` (as `symptoms`), `interventions` (`at`, `by`, `issue`, `text`, newest first) `idle` (as the top-level `idle`, `{code, text}` or null) and `pause` (the last machine sleep: `start`, `minutes`, `grace_end`, or null). Health shows it as one line: "paused for 52 minutes (machine asleep); stall checks resumed at 20:05", or "resume at" while the grace period runs; nothing when no pause is known.
