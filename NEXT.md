# Next

The factory's queue of planned work, in the order it should be done. Each `##` section is one task that stands on its own: its context, the problem, the behaviour it needs, and acceptance criteria that a test can check. A task is done when every acceptance bullet holds and `npm test` passes; then remove its section and say what changed in CHANGELOG.md. Designs that several tasks share live in `docs/`, and a task names the section it builds on.

Work that needs Jaiph first waits for the Jaiph release that has it. Those Jaiph tasks are in the Jaiph repository's QUEUE.md: a usage limit as its own prompt failure, `GET /usage` with `jaiph usage --json`, and tokens and cost on `PROMPT_END`.

## First start: set up the project when the repository has none

Context: on its first start in a repository, the factory files one workflow edit, "Adapt the factory workflows to this repository" (`proposeAdaptation` in `server/factory/intake.mjs`). In a repository that holds only an idea, such as the one the [setup tutorial](docs/server-setup.md) starts from, there is nothing to adapt to, and the instruction to "drop checks that do not apply here" invites an agent to remove checks the project will need.

### Problem

The first issue does not depend on what the repository holds. A workflow edit may change only `.jaiph/`, and an ordinary issue may never change it, so one issue cannot both set up a project and adapt the workflows. Filing the adapt edit with `after` on a setup issue does not work either: when triage splits the setup issue, `releaseDependents` sends the waiting issue back to triage, which a workflow edit never goes through.

### Required behavior

- On the first start, the factory decides without an agent whether the repository has a project: it has one when git tracks any file outside `.jaiph/`, `docs/`, and top-level `README*`, `LICENSE*`, `*.md`, `.gitignore` and `.gitattributes`.
- With a project, the factory files today's adapt edit, unchanged.
- Without one, it files an ordinary issue, "Set up the project this repository describes", source `init`, which goes through triage and may be split. Its body tells the agents to read the repository's docs, plan the smallest working skeleton that passes the check command as the first task, leave features to later issues, ask when the docs do not say enough, and change nothing under `.jaiph/`.
- After each landing, while the adapt edit has not been filed, the factory checks the clone again. The first time a project exists there, it files the adapt edit, once. A rejected, split or rebuilt setup issue changes nothing about that.
- The decision and the deferred edit are recorded in `state.json`, so a restart neither files twice nor forgets.

### Acceptance criteria

- `test/workflows.test.mjs` keeps its test for a repository with a project: the first issue is the adapt edit.
- A new end-to-end test: in a repository with only `README.md` and `docs/idea.md`, the first issue is the setup issue of type `change` in triage; after a patch that adds `package.json` lands, exactly one adapt edit is filed; a restart files nothing more.
- A unit test covers the project check: a repository with only docs and `.jaiph/` has none; one with any other tracked file has one.
- docs/workflows.md ("Adopting the factory") describes both first issues, and step 9 of docs/server-setup.md says to approve the setup issue the factory filed instead of filing a scaffold issue.

## Ship-env names are not agent credentials in the capacity check

Context: an agent credential listed in `ship_env` is removed from the agent container (`dockerCommand` in `server/workers/commands.mjs`), but `Workers.agentCredentials()` (`server/workers/index.mjs`) still reports it, and the `capacity` def passes those names to `read_cursor` in `flows/lib/usage.jh`.

### Problem

With `CURSOR_API_KEY` in `ship_env`, the capacity check reports Cursor as logged in, and the factory may route work to a Cursor agent that has no key.

### Required behavior

- `agentCredentials()` leaves out every name the agent worker does not receive: the `ship_env` names and every schedule's `env` names.

### Acceptance criteria

- A test: with `CURSOR_API_KEY` set and listed in `ship_env`, `agentCredentials()` does not include it and the capacity readings show Cursor as not logged in.

## Credentials: move to the Jaiph release with usage, limits and tokens

Context: the [agent credentials](docs/credentials.md) design, step 4 of its order of work. It needs the Jaiph release that has the three Jaiph tasks named at the top of this file.

### Problem

The factory pins Jaiph 0.16.4 on the host and in the worker image. Jaiph 0.17.0 fails a def call that leaves out an argument, even an untyped one, and takes a `string` argument on `jaiph run` as raw text.

### Required behavior

- `docker/Dockerfile` pins the new runtime by tag and digest together, the setup docs and `jaiph use` in docs/server-setup.md name the same version, and every dispatch passes every parameter of the def, `""` included.

### Acceptance criteria

- A test fails when the control plane calls any contract def without one of its parameters.
- `npm test` and `jaiph test flows` pass on the new version; docs/isolation.md ("The worker image") names it.

## Credentials: prove a stored Claude login in a container

Context: the [agent credentials](docs/credentials.md) design, its open questions on login refresh and shared login folders. Nothing that depends on a stored login is built before this task answers them.

### Required behavior

- An experiment, scripted under `test/` or `chaos/` so it can be run again, with a real Claude login copied into a worker container with `CLAUDE_CONFIG_DIR`:
  - whether a refresh inside the container replaces the refresh token, so that a copy not written back is logged out;
  - whether two prompts at once on one login folder break the login;
  - whether `claude -p "/usage"` works there.
- The answers go into docs/credentials.md, replacing the open questions, with the decision each leads to.

### Acceptance criteria

- docs/credentials.md has no open question on refresh or shared folders, and states how the connector copies a login in and back.

## Credentials: the credential list

Context: the [agent credentials](docs/credentials.md) design, "The credential list".

### Required behavior

- `factory.json` takes `credentials`, a list of `{id, backend, token_env | login, kind?}` checked as the design says. Without the key, the factory builds the list from the variables it reads today, one entry each.
- `jaiph-factory credentials login <id>` runs `claude /login` in a one-off worker container with `CLAUDE_CONFIG_DIR` on `state/credentials/<id>/`, mode `0600`.
- Settings lists the credentials with id, backend and whether a secret is present, never the secret or the variable's name. Nothing routes by the list yet.

### Acceptance criteria

- Config tests for valid and refused lists, and for the default list built from the environment.
- A UI test checks that no secret and no variable name is shown.
- docs/configuration.md owns the key.

## Credentials: one agent worker per credential

Context: the [agent credentials](docs/credentials.md) design, "One worker per credential". Needs the credential list.

### Required behavior

- The connector keys agent containers by credential id. Each container gets only its credential, under the backend's own variable name, or a copy of the login folder with `CLAUDE_CONFIG_DIR`. A container with no run for 15 minutes stops, and a login folder is copied back first.
- `policy.max_agents` stays one limit across all containers. With the default list there is still one container.

### Acceptance criteria

- Worker tests with fake Docker check that each container's environment holds exactly one credential, and that idle stop copies the login folder back.
- The existing worker and isolation tests pass unchanged with the default list.

## Credentials: readings per credential

Context: the [agent credentials](docs/credentials.md) design, "Changes in Jaiph" and "Choice in the workflows". Needs one worker per credential and the Jaiph `GET /usage`.

### Required behavior

- The factory reads `GET /usage` from each running credential worker on today's cadence and calls a new optional host def, `capacity_of(readings)`, in place of `capacity`, under the two-step rule for replacing a def.
- Readings, `out_of_quota` and spend are keyed by credential id. `choose` in `flows/lib/agents.jh` expands each backend of the roster into its credentials in list order and returns `<credential id>=<backend>:<model>` per tier and under `cross`.

### Acceptance criteria

- Flow tests for `choose` with two Claude credentials: the second takes work when the first is over its limit.
- Control-plane tests with stub workers: readings come from each worker, and a stopped worker is read only when needed.
- docs/capacity.md describes readings per credential.

## Credentials: route stages to the chosen credential

Context: the [agent credentials](docs/credentials.md) design, "Routing". Needs readings per credential and the Jaiph `limit` status.

### Required behavior

- Each agent stage runs on the worker of the credential chosen for its tier, or under `cross` for the agent review, and gets `readings` with only that credential.
- A prompt that ends with status `limit` marks the credential `out_of_quota` until `resets_at`, puts the issue back in line, and the next capacity check moves the tier to the next credential. Each worker sets `JAIPH_PROMPT_RETRY_DELAYS` to one short retry.

### Acceptance criteria

- An end-to-end test with two fake Claude credentials: the first reports a limit mid-build, and the issue finishes on the second.
- docs/isolation.md and docs/capacity.md describe routing; the setup tutorial (docs/server-setup.md) loses the host Claude install and its login step.
