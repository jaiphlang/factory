# Changelog

All notable changes to this project are listed here. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

A release takes its notes from the heading `## [x.y.z]` for that version. The summary is what the release says first. What an update does to existing data, and how to get back, is on [Updating the factory](docs/updating.md).

The release workflow publishes the section of a version as its release notes ([docs/releases.md](docs/releases.md)).

## [Unreleased]

### Summary

- **Build records not_run when affected tests are skipped:** a selector skip or missing selector no longer stores `check: "passed"`. The board chip reads **Tests run in Integrate** (neutral), and the reviewing agent gets that label with the selector reason, so a patch never looks tested when nothing ran. Only `failed` still blocks automatic landing; Integrate still runs the full check.
- **The capacity check can see providers out of quota:** the new optional def `capacity_quota(credentials, out_of_quota)` is called instead of `capacity` when the workflows export it, with the providers marked out of quota and when. `capacity` stays required and unchanged; it is removed only in a later release (the two-step contract rule). The shipped workflows adopt the new def in a following release.
- **Build repairs name the failing tests:** when the affected tests fail, the builder's repair prompt lists each failing test with its file and error before the output tail (first 10 failures).
- **One signed release check:** every update path now checks one file, the release's `release.json`, signed by the maintainer with both Ed25519 and ML-DSA-65 (post-quantum, FIPS 204). It covers the update itself, the automatic update, the worker image and the npm package. The manifest names the commit, the npm tarball's sha512 and the worker image's digest, so a factory installs exactly those bytes. The keys are on the maintainer's machine, not in CI, so a stolen GitHub or CI credential cannot make a release that factories install. The check is `node:crypto` only: `gh`, `ssh-keygen` and the GitHub attestation lookup are no longer used.
- **Node 24 or newer:** the post-quantum signature needs the OpenSSL that Node 24 bundles.

### Manual steps

- Upgrade Node to 24 or newer before this update: the factory checks release signatures with it. On Ubuntu, nodesource's setup_24.x, then apt-get install nodejs.

### All changes

- Build: when the affected-test selector skips or is missing, `check` is `not_run` with `check_reason` (the selector's one line); the issue chip and the reviewer prompt say **Tests run in Integrate** with that reason ([capacity](docs/capacity.md#what-runs-at-once)).
- Releases: CI packs the npm tarball once, writes `release.json` (version, tag, commit, the tarball's sha512, the worker image's digest and inputs, the upgrade fields) and attaches both, and the npm job publishes that same tarball. `bin/release keygen`, `sign` and `verify` make the keys, sign a release from the maintainer's checkout after checking the tag's commit and the tarball, and check one. The public keys are pinned in `release/keys.json`, shipped in the package ([releases](docs/releases.md#signing-a-release)).
- Update, the automatic update, the worker image pull and the npm package all read `fetchSignedRelease`. The automatic update's proof is the signed manifest's commit, which the tag must peel to. The signed-tag path (`release/allowed_signers`) and the attestation checks are gone.
- For factories before this release, the release still writes, attests and attaches `worker-image.json` and `upgrade.json`. A later release drops them.
- Signing checks the release against the maintainer's own checkout before it signs: the commit must be on their local `main`, the released tarball must hold exactly the files `npm pack` makes from that commit, the image must come from that commit's Dockerfile, and changes since the previous release under `.github/`, `docker/` or in `release/keys.json` need an explicit flag. It always asks at a terminal. Private keys are sealed with scrypt and AES-256-GCM.
- The launcher checks `pending-update.json` again against the signed release before it moves anything, and installs a private copy of the package it hashed. A checkout request must name the signed commit; the tag is fetched when it is not yet in the checkout.
- Worker image: Node 24.24.0 (from 22.23.5), so the checks that run in it can verify release signatures.
- Affected tests in Build: each test fails after 5 minutes (`FACTORY_TEST_TIMEOUT_MS`), naming its file, instead of holding the Build until its 90-minute budget ends. The runner asks for TAP output on every Node, and finds a failed test's file from its `location:` line, so a failure is run again alone, as intended, to tell it from load.
- The package ships `npm-shrinkwrap.json` (it replaces `package-lock.json`), so its dependencies install at the versions and hashes the signed tarball pins.

## [0.1.2] - 2026-12-13

### Summary

- **A server factory can update itself:** Update in the release banner now works on a global npm install that the factory's user can write, as it already did on a git checkout of a release. The factory downloads the new package and installs it only when its npm provenance verifies for that release tag. The launcher keeps the old package until the new version is healthy and goes back to it otherwise, with the backup.
- **Releases carry upgrade.json:** Update reads this file to decide what an update needs, and releases did not publish it, so Update refused every release. The release now writes it, attests it and attaches it.

### Manual steps

- A server set up from docs/server-setup.md before this release: reinstall the factory as the factory user with npm install -g --prefix ~/.local @jaiph/factory, then uninstall the one in /usr.
- Install gh on that server (apt-get install gh). It verifies releases and needs no GitHub login.
- In that server's systemd unit, delete Environment=FACTORY_SUPERVISED=1 and point ExecStart at /home/factory/.local/bin/jaiph-factory, then daemon-reload and restart.

### All changes

- Release: `bin/release upgrade` writes `upgrade.json` from the tree. It lists the migrations and the shipped files under `flows/`, `skills/` and `scorers/` changed since the previous release tag, and takes the manual steps and the breaking flag from the changelog section's `### Manual steps` and `### Breaking`. The release job checks the file with the factory's own reader, attests it and attaches it to the GitHub release ([releases](docs/releases.md#upgradejson-of-a-release)).
- Update on an npm install: a global install whose package folder and `bin` the factory's user can write is offered Update and the automatic patch update. The package is verified with `gh attestation verify --bundle` against npm's provenance, signed by `release.yml` at that tag. The launcher installs it with `--ignore-scripts`, with the running package moved aside, and puts that back if the install fails or the new version is not healthy ([updating](docs/updating.md#an-npm-install)).
- Release verification works without a GitHub login: the factory reads a release's attestations from GitHub's public API and hands them to `gh attestation verify --bundle`. Before, `gh` looked them up itself, which needs `gh auth login`, so a server without one never verified a release: it built the worker image itself, and Update stayed off.
- Only the launcher of `jaiph-factory start` applies an update. It marks its child with `FACTORY_LAUNCHED=1`. A factory that another supervisor runs with `FACTORY_SUPERVISED=1` no longer offers an Update that nothing would apply; it says why instead.
- Capacity: a build whose test output named a test after a usage limit ("a prompt that failed on a usage limit …") was read as an agent hitting its usage limit. The factory then marked a provider with quota as out of it and held all work. Lines a test runner prints are no longer read for this.
- Capacity: a provider marked out of quota now empties only the tiers the capacity check chose it for. Work on those tiers waits, the others go on, and the status names no agent for an emptied tier. Before, it held all agent work and still showed that agent.
- Tests: `npm test`, and so CI, now runs `server/boot.test.mjs` and the web tests under `web/`, which no run picked up. Three had gone stale and are fixed: the start-up refusal tests still treated schema 9 as newer than the current one, and two web tests named a removed function and an old label. A factory build whose affected tests include `boot.test.mjs` no longer fails on them.
- Server setup installs the factory as the `factory` user into `~/.local` and runs `jaiph-factory start` under systemd without `FACTORY_SUPERVISED=1` ([server setup](docs/server-setup.md#step-5-run-the-factory-under-systemd)).

## [0.1.1] - 2026-12-13

### Summary

- **Score rubrics in their own files:** The builder's confidence rubric and the reviewer's quality rubric moved out of the prompts into `.jaiph/factory/scorers/confidence/scorer.md` and `.jaiph/factory/scorers/quality/scorer.md`. These are files in the Open Factory Spec scorer format, and you edit them on the Flows page. The gates still use the Settings values.
- **Risk is now safety:** Triage rates how safe a change is to land unread, from 1 (needs you) to 10 (safe), where it used to rate risk from 10 to 1. The setting is `policy.min_safety` (default 8): a plan or patch below it waits for you. An existing `policy.risk_threshold` T is read as `min_safety` 11 − T, and stored issues are read as safety 11 − risk. Nothing is lost, and the stricter setting is kept.
- **Schedule time zones:** A schedule can name a `timezone` such as `UTC`. Without one, it follows the server's local time, as before.
- **Workflow changes go through triage:** Triage can now plan a task as a workflow edit, so a request that changes `.jaiph/`, from the inbox or from Edit with a prompt, is built by rewire instead of being built as an ordinary change and refused. A workflow plan always waits for you. Edit with a prompt files a request for triage and takes images like the inbox. Until a factory accepts the new `triage.jh` from the workflow-upgrade issue, its triage cannot mark workflow tasks, so do not use Edit with a prompt between updating and accepting that issue.
- **Scorer files decide the score gates:** Each scorer (confidence, quality, safety) now has one label per score from 1 to 10, each with its own line in the rubric, where it had bands such as "9-10". The file's `passingScore` is the gate: its lowest passing label is the minimum that lands without you. Settings saves the minimum there, and `policy.min_*` can only raise it. A factory keeps its current values until it accepts the new scorer files in the workflow-upgrade issue.

### All changes

- Workflows: every parameter of every exported def in `flows/factory.jh` has a `# name: …` description. Jaiph 0.17 refuses to load a def whose parameter has none (0.16.4 only warned), so the shipped workflows now load on both.
- Triage: each task has a `workflow` flag. A workflow task becomes a workflow edit (type flows, safety 1, built by rewire, plan always held for a person), is never folded into another issue and never goes to a child factory; a re-triage without the flag turns it back into a change. Only a literal `true` counts, so an older `triage.jh` plans as before. Rewire works from triage's plan with the request under it. The issue page shows the plan of a triaged workflow edit, and the check chip reads "Workflows checked when it lands" in a neutral colour ([workflows](docs/workflows.md#editing-workflows), [contract](docs/contract.md)).
- Worker image: the container runs as your uid, which has no `/etc/passwd` entry, so tools that look up their own user (Postgres `initdb`, ssh) failed there. The image now reads a second passwd file through `libnss-extrausers`, and the entrypoint writes a line for the running uid into `/tmp`. No environment variable is involved, so it reaches workflow scripts too ([isolation](docs/isolation.md)).
- Scorers: `init` copies `scorers/`. The build, rewire and review prompts read their rubrics from the scorer files, and a missing or empty scorer fails the step, naming the file. The Flows page and the workflow-upgrade issue list the scorers as shipped files ([scores](docs/scores.md#the-scorer-files)).
- Safety: triage answers `safety` per task, on the scale in `.jaiph/factory/scorers/safety/scorer.md`. For one release the factory still accepts `risk` from older workflows, `deep_from_risk` in `agents.jh` (read as `deep_up_to_safety` 11 − R), and `suggested_risk` on `POST /api/issues`, each converted to safety. Issues show `safety` and `suggested_safety` in the API. History rows written before stay as they were. The demo's `DEMO_HIGH_RISK` is now `DEMO_LOW_SAFETY`. Migration 0009 opens the workflow-upgrade issue for this release's workflow changes ([configuration](docs/configuration.md), [gates](docs/gates.md)).
- Schedules: an optional `timezone` in `factory.json` and the schedules API, a Time zone field on the schedule form, and the zone shown beside the cron. The form's next-run preview counts in that zone ([schedules](docs/schedules.md#in-factoryjson)).
- Daily budget: `policy.max_runs_per_day` defaults to 256 agent runs, in the engine and in the `factory.json` that `init` writes (was 80 and 40). An existing `factory.json` keeps its value ([configuration](docs/configuration.md)).
- Skills page: Add skill, the step boxes and Remove stay on while the factory lands a change, because a save does not wait for that. They are off only while the factory writes another change, with one line saying so, and they come back by themselves. A save whose progress check fails, gets no answer, or runs past a minute always gives the buttons back and says what happened. Each GET the page makes gives up after 20 seconds without an answer, so a factory that stops answering cannot stop the page from refreshing. `GET /api/status` has `clone.writing`.
- Sign-in cookies: two factories on one host and different ports, such as `127.0.0.1:7433` and `127.0.0.1:7434`, no longer sign each other out. Each cookie name carries the port the browser used (`factory_token_7434`); a cookie set before still works ([HTTP API](docs/api.md)).
- Scorers: the control plane reads each scorer file's labels and `passingScore` from its clone (`server/workspace/scorers.mjs`): labels must be the values 1 to 10, once each, with scores that rise with the value. The lowest label whose score reaches `passingScore` is the gate for that score, live when the file lands. A `policy.min_confidence`, `min_quality` or `min_safety` from `factory.json`, this machine, or (for safety) the parent factory applies only when higher, and `min_safety` 11 still means every plan waits. Settings writes a minimum from 0 to 10 into the scorer file and drops the key from `factory.json`, in one commit, and shows where each minimum comes from with a link to its rubric. A missing scorer, or one in the band format, leaves the policy value as before; `/api/status` has `scorers` with what each file gave or why it could not ([scores](docs/scores.md#the-scorer-files)).

## [0.1.0] - 2026-12-08

The first public release of Jaiph Factory.

### Summary

- **A control plane for a repository:** You give it a repository and a Claude login. Issues come from the web UI, an HTTP call, a tracker, or a file dropped in a folder, and scheduled audits file what they find. One agent plans and builds each issue, a second agent reviews it, and the product of every build is a git patch. Nothing an agent writes reaches the repository directly.
- **Gates you can set:** A risky plan waits for you, and so does any patch that is not safe to land without you. A watchdog repairs a stuck run when it can, without an agent. A workflow change that would not load is refused, and the last good workflows keep the factory running.
- **Agents in a read-only container:** With Docker, the clone is seeded into a container that can only produce a patch. The container has no bind mounts left, and it keeps its own runs. Without Docker, agents run as you. `jaiph-factory demo` runs every stage with no model key.
- **Accounts, a ledger, and a checked update:** With accounts on, people sign in with GitHub and each write records who did it. The ledger stays in Markdown files, or moves to SQLite or Postgres. On a release install, Update moves to a newer release only after that release's attestation checks, and returns to the previous version if the new one does not become healthy.
- **Install:** `npm install -g @jaiph/factory`. The command is `jaiph-factory`. The host needs Jaiph 0.16.4. `init` copies the default workflows into the repository, and the factory runs those.

### Experimental

- Parent and child factories, and delegating an issue to a child.
- A remote agent worker (`worker_host`). The isolation you select is still `docker` or `host`.

### All changes

#### Added

- **Who made a write:** Every write records who made it: the signed-in user, an API token's user or name, `token` for `FACTORY_TOKEN` with accounts on, `human` for a token-only factory. A landed commit's `Approved-by` trailer names that person. See [Accounts](docs/accounts.md).
- **GitLab import:** An example flow, `import_gitlab_issues`, imports issues and writes back, for gitlab.com or a self-managed instance ([docs](docs/schedules.md#the-gitlab-import-and-write-back)).
- **A remote agent worker:** With `worker_host`, a remote agent worker keeps its scratch clones and run journals on its host and reads the clone through a read-only mirror there. The factory reads a run's status, journal and patch through the worker's API over the tunnel, and the patch lands through the usual gates. A run on a host that cannot be reached, or that the worker lost, fails with a plain reason and is never run again on this machine. See [isolation](docs/isolation.md#where-runs-worktrees-and-the-mirror-live).
- **A release manifest:** `upgrade.json` is read strictly by the control plane. An automatic update is allowed only when that manifest needs nothing from a person, and an update from a factory older than the manifest supports is refused. See [Updating the factory](docs/updating.md).
- **Rollback:** A release update that does not become healthy within `FACTORY_UPDATE_DEADLINE` returns to the previous tag and restores its backup before that version starts. A development checkout is never moved. See [Updating the factory](docs/updating.md#rollback).
- **Old config rewritten on update:** An update rewrites old `factory.json` keys in one commit (`pull_env` becomes `ship_env`; `policy.build_floor_percent` and `policy.max_drift_minutes` are removed) before that file is read, and opens one workflow-upgrade issue when the shipped workflows changed, without editing those files. A diff that cannot be built is filed without the diff, and start continues. See [Updating the factory](docs/updating.md).
- **An update banner:** A banner tells you about a newer release, with its changelog, on every page. The factory checks GitHub Releases once a day and sends no user data; `update_check: false` turns the check off. On a supervised, clean release install whose `upgrade.json` verifies by its release attestation, **Update** waits until no run is in flight, pulls the release's worker image pin under Docker isolation, and restarts onto the release. **Cancel update** ends the wait ([docs](docs/updating.md#the-release-check)).
- **Per-schedule environment:** A host-worker schedule may list `env` names from the factory's environment; only that schedule's runs receive them ([schedules](docs/schedules.md#per-schedule-environment)).
- **A restart after a crash or a hung tick:** The factory starts again by itself after a crash (an error nothing caught: a clean stop, status 70, and the launcher restarts it with a growing pause, giving up after five quick crashes in a row) and after a tick that hangs for 15 minutes (`FACTORY_TICK_HUNG_MS`). Activity says why once it is back. Every git command in the clone is killed after 10 minutes (`FACTORY_GIT_TIMEOUT_MS`), a lock a killed git left in the clone is removed, and a host worker a killed factory left running is stopped at the next start ([crashes and hangs](docs/operations.md#crashes-and-hangs)).
- **SQLite and Postgres:** The ledger can be kept in SQLite (`FACTORY_LEDGER=sqlite`, one `ledger.db`) or Postgres (`FACTORY_LEDGER=postgres` with `FACTORY_LEDGER_URL`; `pg` is an optional dependency), as well as in files, the default. `kept-in.json` records which; `jaiph-factory ledger move --to files|sqlite|postgres` moves a stopped factory's ledger in any direction, checks the copy, and sets the old one aside; `jaiph-factory ledger set-aside` lists those copies and `--remove <name>` deletes one ([moving a ledger](docs/ledger.md#moving-a-ledger-between-backends), [Decision: ledger store](docs/ledger-store.md)).

#### Changed

- **The npm package is `@jaiph/factory`:** `npm install -g @jaiph/factory`. The command is still `jaiph-factory`.
- **Runs stay in the container:** Under Docker isolation the agent container keeps its own runs and the factory reads them through the worker's API, as it reads a remote worker's; the copies land in the runs directory, so nothing else changes. The container sees the runs directory read-only. `FACTORY_WORKER_RUNS=mount` restores the shared directory for now. Once a run has settled, the container deletes its copy (Jaiph 0.16.4 and later), so its tmpfs holds only runs in flight ([isolation](docs/isolation.md#how-the-factory-reads-an-agents-runs)).
- **A live container is kept:** A factory restart or a retire never stops an agent container that holds a live run: the new process adopts it, and every local docker call has a timeout, a log line and, after a stop or rm that times out, a probe-only suspect state ([isolation](docs/isolation.md)).
- **The container is seeded:** A local agent container is seeded instead of bind-mounted: right after it starts, the factory puts in the clone at `/repo`, the last good workflows at `/last-good`, and its own files (entrypoint, contract, audit digest, test selector, demo agent) at `/inputs/factory`, all owned by root and read-only to agents; the entrypoint runs once they are sealed. When the clone moves, the next run goes to a fresh container at the new commit. A custom worker image no longer needs the factory's files ([isolation](docs/isolation.md#how-a-local-container-gets-the-clone-and-the-factorys-files)).
- **No bind mounts left:** A local agent container has no bind mounts left (except the runs directory under `FACTORY_WORKER_RUNS=mount`). Related repositories and siblings' landed snapshots are seeded at `/context/<name>`, and a refreshed or new one moves the next run to a fresh container. Scratch clones live in the container's own `/scratch` volume, and a budget-cut run's partial work is read from there through the connector. The improvement audit gets a digest the factory builds and hands off, instead of the runs, the archive and part of the ledger; in a local container its agent can no longer open old runs itself. `/archive`, `/ledger`, `/runs` and `/scratch` are no longer mounted there ([isolation](docs/isolation.md)).
- **Jaiph 0.16.4:** The worker image is built on the Jaiph 0.16.4 runtime (`ghcr.io/jaiphlang/jaiph-runtime:0.16.4`, pinned by digest), which can delete a finished run; CI installs the same version. Run `jaiph use 0.16.4` on the host so the two match.
- **The full check runs once:** Build never runs the full check; Integrate runs it once per patch, on the tree that lands. When the affected-test selection is not trusted, Build runs no tests and logs one line ("the full check runs in Integrate (package.json changed)"); a changed test helper runs the tests that import it. `build_check` and `policy.max_parallel_checks` are removed along with the check slots: an old `factory.json` that sets them loads with one note ([configuration](docs/configuration.md)).
- **Tokens only where a schedule names them:** `GITHUB_TOKEN` and `FACTORY_GITHUB_API` are no longer granted to every host run: the GitHub schedule lists them in `env`. To keep the GitHub import, add `"env": ["GITHUB_TOKEN", "FACTORY_GITHUB_API"]` to its schedule in `factory.json`; with none, keep a disabled schedule that lists them so the workflows still load.
- **Environment names refused:** `ship_env` and a schedule's `env` refuse system names (`PATH`, `HOME`, `LD_*`, `DYLD_*`, `NODE_OPTIONS`, `JAIPH_*`) and every key the factory grants itself.
- **One triage row:** A triage settle is one row on the Floor and in History, with the values it set.
- **The header eye:** The header eye is 24px, a block centred in the 32px title row so the wordmark stays on the tab centre line.
- **Live elapsed time:** Running steps and runs show live elapsed time, including Running now on the Floor and the issue working box.
- **The line reads Check:** The line on the Floor is New, Triage, Plan, Build, Check, Review, Land and Ship. The merge step is now called Check (Merging is Checking), and runs are tagged Rebasing or Checking. Stored state ids and API fields are unchanged.
- **Ready to ship:** Landed work is now Ready to ship: one row per commit your checkout lacks (factory commits such as Settings saves included), the Ship button, and one status line. Issues show a Shipped mark once a ship carries their commit; the running commits moved to Settings.
- **Scores in the write-up:** Scores on an issue sit in the reviewer's write-up (summary, then Scores, then the rest), not a separate panel.
- **Issues move only through the store:** Issues change only through the store, and its writes are asynchronous. A step that read an issue open can no longer move it out of done, reverted, rejected or split; the write fails as a conflict and Activity shows "refused a late step: …". A person's Reopen is the way back ([Decision: ledger store](docs/ledger-store.md)).
- **The improvement digest comes from the store:** The improvement audit gets its digest from the store on every worker, the host included ([isolation](docs/isolation.md)).
- **Integrate has a time budget:** `budget_integrate_minutes` for each check a batch may run (1 + ⌈log₂ n⌉ for a batch of n). Past it, a lone patch waits in Needs attention and a batch goes back with each patch integrating alone ([capacity](docs/capacity.md)).
- **A supervisor restarts on any error:** A supervisor of your own should restart the factory on any error status, not only 75 ([operations](docs/operations.md#run-the-factory-under-a-supervisor)).

#### Fixed

- **A capacity check is not left hanging:** A factory restarted while it was reading agent capacity no longer holds every agent run for ten minutes: a check that never finished is made again at once ([capacity](docs/capacity.md)).
- **One bad issue does not hold the line:** An issue whose stage cannot start no longer holds the whole line, failing every tick: it is passed over and tried again with a growing pause, and goes to Needs attention when it alone keeps failing for five minutes. An error several issues share stays a tick error and parks none of them ([the pipeline](docs/pipeline.md)).
- **Git status takes no lock:** The factory's own git takes no optional lock, and neither does the startup selfcheck's status, so a `git status` beside a save can no longer fail that save on `index.lock` and leave the clone dirty.
- **A landed commit stays landed:** An Integrate that landed its commit in the clone, but whose "done" write was lost (a dropped database connection, a kill), no longer sends a landed issue to Needs attention: the commit is found in the clone and the landing finished ([watchdog](docs/watchdog.md)).
- **A failed refresh stays on the page:** A failed refresh no longer flashes above the page for an instant and vanishes. It was placed above the page before the page drew it among the notices, and the redraw from cached answers that followed cleared it as if the server had answered. It now appears with the other notices and stays until a refresh the server answers, or Dismiss.
- **A lane wait is called a lane wait:** Approved patches held because taking your branch failed (a sync that failed or stopped on a conflict) are no longer shown as "waiting for another issue" on the Floor line and legend. That hold is the lane's, and is reported as a lane wait with the same text.
- **A fetched commit reseeds the container:** A sync of a new commit on your branch no longer fails with "the factory's clone does not have your commit" when Docker isolation is on. The agent container's copy of the clone was made before the factory fetched your commit, and the container was kept because the clone's own commit had not moved. A fetched commit the clone does not hold now moves the sync to a freshly seeded container ([isolation](docs/isolation.md#how-a-local-container-gets-the-clone-and-the-factorys-files)).

#### Removed

- **The Firecracker decision record.** [Decision: sandboxing](docs/sandboxing.md) replaces it: a microVM or a sandbox service becomes one more way to start the worker, behind one API.
