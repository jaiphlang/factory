# The watchdog

**Summary.** A deterministic check at the end of every tick that notices stuck runs, orphaned issues and repeating errors, fixes what it can with no agent, and reports the rest as typed symptoms.

At the end of every tick, also while paused or after a failed tick, `server/factory/watchdog.mjs` looks for stuck work, with no agent. It fixes what it can; each fix is one sentence in Activity and on the issue, by `watchdog`:

- **An issue in flight with no run** (triaging, building, reviewing, merging or landing for a minute with no run in flight) goes back where its stage starts, with a history note. A landing goes to Needs attention instead: it may have committed. A run the worker no longer knows is already sent back in line when it settles (see [the pipeline](pipeline.md)).
- **A run whose worker is gone** (a replaced agent container that exited and could not restart) is cleared, and its issue goes back in line.
- **A worker that exited and whose own restart failed** is started again, at most once a minute.

Fixes on an issue count (`interventions` on the issue) until one of its runs succeeds or you retry it. The third goes to Needs attention instead of another fix.

What needs a diagnosis becomes a typed symptom, said once in Activity and on its issue, and listed in `/api/status` as `symptoms` (`type`, the run and issue, a sentence, `since`, and for a run the tail of its journal): `stalled`, no new event in the run's `run_summary.jsonl` for [`policy.stall_minutes`](configuration.md) (default 10); `overtime`, a run past its stage's limit (triage 30 minutes, build 180, agent review 60, merge 60, landing 20); `worker_down`, a worker that still does not start; `queue_idle` and `lane_idle`, work waiting with nothing running for `stall_minutes` and no known reason (paused, a tick error, [`idle`](pipeline.md#where-a-human-decides)); `tick_error`, the same tick error for five minutes, which also has its one issue. jaiph's heartbeat (a `LOGWARN` such as `prompt claude: no new output for 183s`) is not an event: it comes every few minutes while an agent is silent, so the stall counts from the last other event, and a heartbeat whose seconds grow counts as the stall too. Symptoms are only reported; the watchdog does not act on them.

## When the machine sleeps

On a laptop the factory stops while the machine sleeps, and its runs' journals look silent for as long. Each tick hands the watchdog the wall time and a monotonic reading (`server/factory/pause.mjs`). A gap between two ticks of more than three tick intervals, and at least two minutes, is a pause; a slow tick under that is not. Its length is the part of the gap the monotonic clock did not count (it stands still while macOS sleeps, and when the wall clock jumps), or the whole wall gap where it ran on.

A pause is said once in Activity: "The machine was asleep or paused for 60 minutes, so the watchdog leaves that time out of its stall checks and resumes them in 5 minutes." Then no `stalled`, `overtime`, `queue_idle` or `lane_idle` symptom is raised until [`policy.pause_grace_minutes`](configuration.md) (default 5) have passed. A run's silence counts again from the end of that grace period, so the silence a symptom reports never overlaps a pause, and the doctor never gets a run for the machine's sleep; jaiph's heartbeats from before then are no evidence either. A run that is still silent `stall_minutes` after the grace period is flagged as usual. Stage time limits and the watchdog's other timers move on by the pause. `/api/status` lists the last pause since the start as `pause` (`start`, `minutes`, `grace_end`), or null: pauses are kept in memory only.
