# Chaos run

**Summary.** `npm run chaos` starts several factories on one repository with a stand-in agent, injects faults from a seeded plan (agent runs that fail or time out, commits pushed straight to the shared origin, factories killed mid-run and started again, runs a person cancels, a Postgres ledger's connections cut), and checks invariants between rounds and at the end. It prints the seed, and the same seed replays the same faults. It is separate from `npm test`, needs no Docker and no model, and skips itself inside a container. CI runs seed 777 on each ledger backend ([CI](releases.md#ci-on-pull-requests)).

## Running it

```bash
npm run chaos                          # a random seed, the default scenario
npm run chaos -- --seed 1234           # replay a run
npm run chaos -- --seed 1234 --plan    # print that run's fault plan and stop
npm run chaos -- --factories 2 --rounds 3 --round-seconds 15 --drain-seconds 120
```

| Option | Default | What it changes |
|---|---|---|
| `--seed <n>` | random | Every random choice in the run. |
| `--factories <n>` | 3 | Factories on the shared repository. |
| `--rounds <n>` | 5 | Rounds of faults. |
| `--round-seconds <n>` | 20 | How long each round runs. |
| `--drain-seconds <n>` | 240 | The most the end waits for the factories to settle. |
| `--keep` | off | Keep the scratch directory after a run that passed. |
| `--force` | off | Run inside a container anyway ([below](#containers)). |

It needs `git`, `python3` and `jaiph` on the PATH, like the end-to-end tests. The default scenario takes about three to five minutes.

The factories keep their ledgers in files unless `FACTORY_LEDGER` says otherwise: `FACTORY_LEDGER=sqlite npm run chaos`, or `FACTORY_LEDGER=postgres FACTORY_LEDGER_URL=postgres://… npm run chaos`, which gives each factory its own schema and lets the plan's cuts happen ([the ledger store](ledger-store.md)). The factories refuse a ledger write nobody awaits or one made outside the store (`FACTORY_LEDGER_GUARD=throw`). The summary counts, per factory, the writes refused because the issue had changed: a race the factory noticed, not a failure.

## What it builds

In a scratch directory under the system temp directory:

- `origin.git`, a bare repository that refuses anything but a fast-forward, set up by `init` with check `test -s README.md`, `max_parallel_builds` 2 and `max_runs_per_day` 200.
- `dev`, a developer's checkout that pushes commits to the origin outside any factory.
- `f1`, `f2`, … one per factory: its own checkout of the origin (`workspace`), state directory (`state`, holding the ledger and the factory's clone), run journal (`runs`) and log (`factory.log`). Each is `bin/factory start --isolation host` in its own process group, on a loopback port.

The agent is `chaos/agent.mjs`, reached through Jaiph's cursor backend in custom-command mode as the [demo](../README.md) agent is. Each issue is titled `chaos <key> @<file>`; its build appends the line `chaos-patch <key>` to that file. About half the issues name `SHARED.md`, which every factory edits, so their patches conflict in the check and in sync. Every other prompt goes to `demo/fake-agent`, which resolves a conflict by keeping both sides.

A stand-in human works each factory between faults (`chaos/operator.mjs`): retries an issue that needs attention (twice at most), approves a patch waiting for review, rejects the workflow adaptation every factory proposes on its first start, and moves commits between the factory's checkout and the origin. It pushes when the checkout is ahead, fast-forwards it when it is behind, and resets it to the origin when they diverged, so the factory's clone merges the origin into its own commits. It asks the factory to pull when its clone is ahead.

## The faults

The plan is made from the seed before anything starts (`chaos/plan.mjs`). Each round:

- one to three issues filed at random factories;
- maybe a commit pushed straight to the origin, appending `chaos-commit <key>` to `SHARED.md` or `NOTES.md`;
- maybe a kill: one factory's whole process group gets SIGKILL while a stage is in flight (`landing` is the likeliest pick, then `merging`, `building`, `reviewing`, `triaging`, or any time), or at a fallback time if that stage is not seen; it starts again on the same state after up to two seconds;
- maybe a person's cancel: at one factory, the run of an issue that is `building`, `reviewing`, `landing`, `merging` or `triaging` is cancelled from its issue page, racing what settling that stage writes; if no such run is seen in time, nothing is cancelled;
- maybe a cut: every connection to the ledger's database is ended at once, as a restarted server would. Only with a Postgres ledger; otherwise the cut is skipped.

Every agent call can also fail (exit 1), time out (8 s, then exit 124) or answer slowly (3 s). Whether it does depends on the seed, the factory, the kind of prompt, the issue and how many times that call was made before, never on when it happens.

## The invariants

Checked after every round, and with the two end-only ones after the drain (`chaos/invariants.mjs`):

| Invariant | Fails when |
|---|---|
| no issue is lost | an issue the harness filed is not in its factory's ledger |
| no issue is running without a live owner | an issue stays in a running state (`triaging` … `landing`) across two reads 1.5 s apart with no run in flight for it |
| no patch or commit is applied twice | a marker line appears more than once in the origin or in a factory's clone |
| every landed patch is in its clone and, once pushed, in the origin (end) | a `done` issue's line is missing from its clone, or from the origin once the clone is pushed; or an issue's line is in the origin while its ledger does not say `done` |
| no independent commit is lost | a commit pushed to the origin directly is no longer in its history, or its line is gone |
| the origin's main only fast-forwards | main ever moved to a commit that does not contain the previous one |
| every issue ends done, closed or waiting for a human (end) | an issue is in a state the factory still owns after the drain |
| a closed issue stays closed | an issue the harness saw `done`, `reverted`, `rejected` or `split` is later in an open state |
| no factory logged a floating write, a write outside the store or an uncaught error (end) | a factory's log has a ledger write nobody awaited or one made outside the store, an uncaught or unhandled error, or a `TypeError`, `ReferenceError`, `SyntaxError` or `RangeError` |
| budget and concurrency limits hold | a status read shows more builds at once than `max_parallel_builds`, more agent runs at once than the agent slots (`max_agents`), two runs writing to the clone at once (Ship may run beside an Integrate, whose result waits for it before it lands, but no two other lane runs overlap), or more agent runs than the daily budget |

The drain stops faults and lets the factories finish, with the stand-in human still at work, until for three reads in a row nothing is in flight, no issue waits on the factory, and every clone without a sync problem is in the origin; or until `--drain-seconds` is up.

## Reading the results

```
chaos: seed 1234, 3 factories, 5 rounds
chaos: replay with: npm run chaos -- --seed 1234
round 1/5: filed f2-r1-1, f3-r1-2; origin commit origin-r1 · invariants ok
round 2/5: filed f1-r2-1; killed f1 while landing, back after 1.4s · invariants FAILED
    FAIL no patch or commit is applied twice
       "chaos-patch f1-r2-1" is 2 times in f1's clone
...
f1: 3 done, 1 attention, 1 rejected
invariants:
  PASS no issue is lost
  ...
chaos: FAILED 1 of 10 invariants, seed 1234
```

Exit status: 0 when every invariant held or the run was skipped, 1 when an invariant failed, 2 when the run could not be set up or finish (a missing tool, a factory that would not start). On a failure the scratch directory stays, and its path is printed: `chaos.log` has the plan and every action, `agent.log` every agent call with its fault, `f*/factory.log` each control plane's log, and `f*/state/ledger` each ledger.

A failure is a finding about the factory, not about the harness: file it as an issue with the seed and the replay command.

## What a replay repeats

The plan, the agent's faults per call, and the human's choices are the same for the same seed and options. The processes are not: how far a stage gets before a kill, and so which kill lands mid-land, depends on timing, so a replay can take a different path. A finding that does not come back on the first replay usually does on a second.

## Containers

The run refuses to start inside a container and prints `chaos: skipped: …` with exit status 0, so a check that runs it does not fail. It looks for `/.dockerenv`, `/run/.containerenv`, or a container runtime named in `/proc/1/cgroup`. A container that shows none of these (some cgroup v2 setups) is not detected.

Why: the run starts three control planes, three `jaiph serve` workers and their git and agent processes, and listens on loopback ports. The factory's agent container ([isolation](isolation.md)) limits processes to 1024 and `/tmp` to 2 GB and has a read-only root filesystem; a chaos run there competes for those limits with the build that launched it, and its findings may be about the container, not the factory.

What was tried: with `--force`, the default scenario and a smaller one (two factories, two rounds) ran to the end inside the container this harness was built in, so the harness itself works in a container (it uses no Docker, passes its own git identity, and needs only loopback ports and the temp directory). The skip is a default, not a hard limit. The agent container is where the flow below skips itself.

## As a schedule

`chaos_check` is an example def of `factory.jh` (`flows/schedules/chaos.jh`) that runs the harness and returns what it finds, which the factory files ([results](schedules.md#results)). Add it on the Schedules page or with `POST /api/schedules`, as a flow schedule with no arguments; the factory ships none, so nothing runs until someone adds it, and `"enabled": false` adds it paused.

```json
{ "id": "chaos", "title": "Chaos run", "cron": "0 4 * * 0", "def": "chaos_check", "args": {}, "enabled": false }
```

- The harness is `node chaos/run.mjs` in the factory's clone, or the command in `FACTORY_CHAOS_CMD` (a repository without `chaos/` needs it). The run takes several minutes.
- **Pass:** no issue is filed. **Failure:** one agent step reads the seed, the failing invariants and the log, and writes the issue text; the control plane files it like an audit finding, so it goes through triage, review and the safety gates and is never committed directly. The body always carries the seed, the replay command and a log excerpt. The same failing invariants are not filed again while their issue is open or rejected.
- **Skipped:** in the agent container (Docker isolation), or without a harness, the run ends with no findings and the reason as its summary. Use host isolation for this schedule. A harness that cannot start (exit 2) fails the run instead.
- The run is an agent def, so it counts against the daily run budget and waits for capacity, even when it skips.
