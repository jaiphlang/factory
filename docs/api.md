# HTTP API

**Summary.** Every route the control plane serves under `/api`, how to authenticate, and the status codes to expect. This page is a reference, derived from the router in `server/http/` (`index.mjs` is the guard and dispatcher; `control.mjs`, `issues.mjs`, `files.mjs`, `runs.mjs`, `stats.mjs` and `accounts.mjs` hold the routes). What a route means is on the page that owns the feature, linked per area; the UI uses nothing else.

## Authentication and guards

Every request passes these checks, in this order, before any route runs:

1. **Host.** The `Host` header must be one the factory serves (loopback names with its port, `FACTORY_HOST`, `FACTORY_PUBLIC_HOSTS`), else `421`.
2. **Origin.** A cross-origin `Origin` is refused with `403`.
3. **Token.** With a token configured, send it as `authorization: Bearer <token>` or as the `factory_token_<port>` cookie that `POST /api/login` sets. Browsers keep cookies per host, not per port, so each cookie name carries the port the browser used, and two factories on one host (`127.0.0.1:7433` and `127.0.0.1:7434`) keep their own; an address with no port uses the name without a suffix. A cookie from before names carried the port is still read. Without it: `401 token required`. Where the token comes from, and `FACTORY_TOKEN=off`: [the UI token](configuration.md#the-ui-token). The workflows' token, which flows on the host worker read from `FACTORY_API` ([schedules](schedules.md#reaching-the-factorys-api)), opens only `GET /api/issues`, `POST /api/issues`, `GET /api/issues/<id>` and `POST /api/issues/<id>/reported`; any other call with it is `401`.
4. **Body.** Every `POST` must send `content-type: application/json` (else `415`) and a JSON object (else `400`). The limit is 1 MB, or 15 MB for `POST /api/attachments` and `POST /api/issues` (else `413`).

With [accounts](configuration.md#accounts) on, a session cookie (`factory_session_<port>`, from signing in with GitHub) is accepted instead, and each call needs the role in the table there: `403` with a sentence when the role is too low, `401` when it was taken away. The token stays an admin. `GET /api/session` (`{accounts, user, signed_in, token}`), `GET /api/auth/github/login` and `GET /api/auth/github/callback` need no sign-in; the callback always answers `302` to `/`, or to `/?signin=<denied|state|failed|access|setup>` on a failure. A personal or automation [API token](api-tokens.md) (`fct_…`) is sent the same way as a bearer and takes its own role from the same table; a revoked or expired one is `401`. `POST /api/logout` ends the caller's session and `POST /api/sessions/end-all` (admin) ends every one.

`POST /api/login` skips the token check: `{token}` answers `200 {ok: true}` with the cookie (`HttpOnly`, `SameSite=Strict`, 30 days) or `401 wrong token`. With no token configured it always answers 200, except with accounts on, where it answers `401`.

`GET /healthz` answers `200 {status: "ok"}` and needs no token, only a valid `Host`.

`GET /llms.txt` is a short guide for an agent driving the factory over this API: how to authenticate, the common calls with `curl`, the issue actions and the rules an agent follows. Like the UI files it needs no token; it holds no data. `test/llms.test.mjs` keeps it true to the router and this page.

Errors are `{error: "<sentence>"}`. Besides the codes above and those listed per route: `404` for an unknown endpoint (or a method a route does not take), `409` when the factory refuses the action in its current state, `400` for a rejected file or skill or an issue-action body field that action does not accept, `500` for a bug. In the tables, "token" means the rule above applies; reads need it as much as writes.

```bash
curl -X POST localhost:7433/api/pause -H 'content-type: application/json' \
  -H "authorization: Bearer $FACTORY_TOKEN" -d '{"paused": true}'
```

## Status and control

| Route | Request | Answer |
|---|---|---|
| `GET /api/status` | | `200` everything the Floor and Settings show: `project`, `paused`, `counts`, `needs_you`, `in_flight`, `idle`, `health`, `symptoms`, `policy`, `check`, `worker`, `clone`, `usage`, `budget`, `last_error_at`, `auth_mode`, `update` (a newer release, or null), and more. Never the token. Does not include run or end-to-end stats. |
| `GET /api/stats` | query `hours` (the Floor sends 24) | `200` run and end-to-end times from the ledger CSVs, never git, cached for a minute. Minutes and counts; the page formats them. [Capacity](capacity.md) |
| `GET /api/activity` | | `200 {events}`: the newest 80, newest first. A triage settle is one event ([pipeline](pipeline.md#how-triage-cuts-the-work)). |
| `GET /api/progress` | | `200` this factory's own progress, as [factories](factories.md#reading-the-factories-below) describes. |
| `POST /api/pause` | `{paused: bool}` | `200 {paused}`. |
| `POST /api/restart` | | `202 {restarting: true}`; the launcher starts the factory again when it supervises it (`restartable` in status). |
| `POST /api/update` | | `200 {update}`: Update. It waits until no run is in flight, then restarts onto the release. `409 {error}` with the plain reason when Update is off. [Updating](updating.md#the-release-check) |
| `POST /api/update/cancel` | | `200 {update}`: Cancel update. Stops the wait; work resumes. |
| `POST /api/settings` | any of `policy`, `check`, `worker_image`, `add_context`, `edit_context`, `remove_context`, `add_child`, `remove_child`; optional `where: "machine"` or `reset: <overlay key>` | `reset` and `where: "machine"` answer `200 {commit: false, policy, check, children}` (no save run). A `factory.json` change answers `202 {run_id}` (a commit; follow it at `/api/files/saves/<run_id>`); other answers are `200 {policy, check, children}`. Children stay in the ledger, not the file. [Configuration](configuration.md) |
| `POST /api/token` | | `200` stores a token for a factory with none; `409` when it has one or runs with `FACTORY_TOKEN=off`. |
| `POST /api/selfcheck` | | `202 {run_id}`. |
| `POST /api/agent-ping` | | `202 {run_id}`. |
| `POST /api/usage-probe` | | `202 {run_id}`, or `202 {already: true}` when one is running. |
| `POST /api/context/sync` | | `202 {syncing: [names]}`: refreshes the related repositories. |
| `GET /api/clone` | | `200 {commits, branch}`: the last 12 commits. |
| `POST /api/clone/ship` | | `202 {queued: true}`. `/api/clone/pull` is the old name. [Where the work lands](checking-and-landing.md#where-the-work-lands) |
| `POST /api/clone/sync` | `{feedback?}` | `202 {run_id}`: retries the sync. `feedback` is a note for the agent that resolves a conflict. `clone.sync` in `/api/status` is the last sync (`status`: `in-sync`, `fast-forwarded`, `rebased`, `unresolved`, `failed` or `invalid`, with `error` and `summary`; `at` is the latest attempt and `since` is when a failing error first appeared), and `clone.sync_error` is set while it holds Integrate. [Taking your commits](checking-and-landing.md#taking-your-commits) |
| `POST /api/worker/retry` | | `202 {retrying: true}`: the remote agent worker tries again now. |
| `POST /api/worker/trust` | `{fingerprint}` | `202 {trusted: true}`: accepts the remote worker's host key. |
| `GET /api/needs` | | `200 {children}`: what waits for you in the factories below. [Factories](factories.md#reading-the-factories-below) |
| `GET /api/tokens`, `POST /api/tokens`, `POST /api/tokens/<id>/revoke` | | Admin only: list, create and revoke [API tokens](api-tokens.md). |
| `POST /api/logout` | | `200 {ok: true}`: ends the caller's session and clears its cookies. |
| `POST /api/sessions/end-all` | | Admin only. `200 {ended}`: ends every signed-in session. |

## Issues

Ways in and the patch rules: [Ways in](intake.md). States and actions: [the pipeline](pipeline.md).

| Route | Request | Answer |
|---|---|---|
| `GET /api/issues` | query `external` (a type, such as `github`), `unreported` (`1`) | `200 {issues}`: the short card of each. `external` keeps the issues filed from there; `unreported=1` keeps those that ended (done, rejected, undone) and are not marked reported, and each card then has `outcome`, the factory's sentence for it ([outside issues](intake.md#outside-issues)). |
| `POST /api/issues` | `title` or `body` (one is required); optional `priority` (`very high`, `high`, `medium`, `low`, `lowest`), `suggested_safety` (1-10 or `null`; an older `suggested_risk` R is read as 11 − R this release), `source` (`api`, `audit:<name>`, else `human`), `external` (`{type, id, url, trusted}`, optional `project` and `author`). With `patch` (text) and optionally `name`: a [submitted patch](intake.md#submitted-patches), `body` is its note. | `201` the issue; `200` the issue already filed for the same `external` `type`, `project` and `id`. `400` for no message, a bad `priority`, `suggested_risk` or `external`, or an unreadable patch. |
| `GET /api/issues/<id>` | | `200` the issue with `runs` (and their summaries), `related`, `has_patch`, `cancellable`; `404` unknown. |
| `GET /api/issues/<id>/patch` | | `200` the patch as text; `404` when none yet. |
| `GET /api/issues/<id>/file` | query `path`, `side` (`before`, else `after`) | `200 {path, side, text}`, or `missing`, `binary`, `too_large` instead of `text`. `404` when the patch does not change `path`; `409` without a base or when the patch no longer applies. |
| `GET /api/issues/<id>/raw` | same query | `200` the raw image, audio or video bytes (10 MB at most). `415` for another type, `404` when absent on that side, `413` when too large. |
| `POST /api/issues/<id>/action` | `action` and the fields below | `200` the issue. `400` when the body has a field that action does not accept (the sentence names the field; when a note is allowed it says to use `text`). `409` when the action is not available in the issue's state. |
| `POST /api/issues/<id>/reported` | `{state}`: the issue's current end state | `200 {id, state, reported}`; `409` when the issue has no `external` or is not in that end state. |
| `POST /api/issues/<id>/delegate` | `{child}` | `200` the issue; `409` on refusal. [Factories](factories.md) |
| `GET /api/search` | query `q` (200 characters) | `200 {results}`: up to 8 issues. |
| `POST /api/attachments` | `{data}`: base64 image | `201 {name, ref}`; `400` when it is not an accepted image. |
| `GET /api/attachments/<name>` | | `200` the image; `404`. |

Body fields per `action` (only these; `by` is never a client field). A note is always `text`, never `note` or another name:

| `action` | Fields | Note |
|---|---|---|
| `comment`, `answer` | `text` (required) | |
| `revise_plan` | `text` (required) | |
| `request_changes` | `text` (required), optional `fresh` | |
| `approve_plan` | optional `plan`, optional `text` | Non-empty `text` goes in the thread and is the builder's feedback; it is not a change request. |
| `approve` | optional `text` | Non-empty `text` goes in the thread only. |
| `send_to_build`, `reject`, `reopen` | optional `text`; `reject` also optional `dependents` | |
| `priority` | `priority` | |
| `retry` | optional `fresh` | |
| `cancel`, `undo` | (none) | `undo` drops an unshipped commit from the clone, or files an "Undo I-0042" patch issue for a shipped one ([Undo](checking-and-landing.md#undo)). |

`via` is also accepted on `approve`, `approve_plan`, `revise_plan`, `request_changes`, `answer`, `comment` and `reject` (the parent proxy sets it). The parent hop `POST /api/children/.../action` accepts only `action`, `text`, `plan` and `via`, forwards those three plus `via`, and refuses any other field with the same `400`.

## Runs and workflows

| Route | Request | Answer |
|---|---|---|
| `GET /api/runs` | query `limit` (default 50, at most 200), `offset` | `200 {runs, …}`, each with its `issue` when known. |
| `GET /api/runs/<key>` | | `200` the run with its steps, `cancellable`, `graphable`; `404`. Archived days are searched too. |
| `GET /api/runs/by-id/<run_id>` | | `200 {key}`; `404` when the run is not on disk yet. |
| `GET /api/runs/<key>/steps/<seq>/<stream>` | | `200` a step's output; `404`. |
| `GET /api/runs/<key>/artifacts/<path>` | | `200` the file as a download; `404`. |
| `POST /api/runs/<key>/cancel` | | `202 {ok: true}`; `404`. |
| `GET /api/defs` | | `200 {defs}`: the defs the workers expose. |
| `GET /api/graph` | query `source` (default `factory.jh`), `def` (`main`), `depth` (`2`) | `200` the call graph; `404` when the source is not found, `422` when it cannot be drawn. |

## Files and skills

Everything saved here is a commit to the clone through the validated save path: `202 {run_id}`, followed at `GET /api/files/saves/<run_id>`.

| Route | Request | Answer |
|---|---|---|
| `GET /api/files` | | `200 {files, head, drift, runs_dir, flows}`. |
| `GET /api/files?path=<p>` | | `200 {path, content, head}`. |
| `GET /api/files/shipped?path=<p>` | | `200 {content}`: the shipped version. |
| `POST /api/files/check` | `{path, content}` | `200` the validation result. |
| `POST /api/files/save` | `{files: [{path, content}], message}`: 1 to 20 files | `202 {run_id}`; `400` for a bad count or path. |
| `POST /api/files/keep` | | `202 {run_id}`; `400` when no shipped file differs from the record. |
| `GET /api/files/saves/<run_id>` | | `200` the save's record, or `{status: "running"}`. |
| `POST /api/files/prompt` | `{instruction}` | `201` a workflow-edit issue. [Workflows](workflows.md) |
| `GET /api/skills` | | `200 {steps, skills}`. |
| `POST /api/skills` | new skill fields | `202 {run_id}`. |
| `POST /api/skills/fetch` | source fields | `200` a GitHub skill for review; nothing is saved. |
| `POST /api/skills/install` | `{name, …, source}` | `202 {run_id}`. |
| `POST /api/skills/<name>/stages` | `{stages}` | `202 {run_id}`. |
| `POST /api/skills/<name>/remove` | | `202 {run_id}`. |

## Schedules

Fields and rules: [Schedules](schedules.md#the-api).

| Route | Request | Answer |
|---|---|---|
| `GET /api/schedules` | | `200 {schedules, flows, suggestions}`; each flow is `{name, params, agent}`, `agent` true when it takes `readings`. |
| `POST /api/schedules` | `{id, title, cron, def, args}`; optional `timezone` (an IANA name; `null` or `""` clears it on a change), `worker` (`agent` or `host`), `enabled`, `env` (host-worker name list; `null` or `[]` clears it on a change; [host-only and reserved-name rules](schedules.md#per-schedule-environment)) | `202 {run_id}`; `200 {schedules}` when the file does not change; `409` when invalid. |
| `POST /api/schedules/<id>` | the fields to change | as above; `404` for an unknown id. |
| `POST /api/schedules/<id>/delete` | | as above; `404` for an unknown id. |
| `POST /api/schedules/<id>/run` | | `202 {run_id}`, or `202 {queued: true}` for Ship; `404` for an unknown id. |

## Factories

Parent and child: [The tree of factories](factories.md). A child that does not answer is `502`.

| Route | Request | Answer |
|---|---|---|
| `GET /api/factories` | query `down`, `up` (levels) | `200 {tree, instance}`. |
| `POST /api/factories/<id>/start` | | `200 {child}`; `409` on refusal. |
| `POST /api/factories/<id>/stop` | | `200 {child}`; `409` on refusal. |
| `GET /api/children` | | `200` every factory below. |
| `GET /api/children/<id>/<path>` | `path`: `issues`, `issues/<id>`, `progress`, `runs`, `runs/<key>`, `landed` or `children/<id>/…` | `200` what the child answers for `issues`, `progress`, `runs` and nested `children`; `404` for an unknown child or path, `502` when it fails. |
| `GET /api/children/<id>/…/landed` | nested `children/…` hops included | `200` only `{path, commit, host, clone}`, from the child's `/api/status` ([Factories](factories.md#reading-the-factories-below)); `404` for an unknown child, `502` when it fails or has no snapshot. |
| `POST /api/children/<id>/…/issues/<id>/action` | `action` (`approve`, `approve_plan`, `revise_plan`, `request_changes`, `answer`, `comment`, `reject`); optional `text`, `plan`, `via` only (nested `children/…` hops included) | `200` only `{id, state}`. Fields and allowed actions: [Issues](#issues), [Factories](factories.md#what-waits-for-you). Other non-GET methods on the children proxy are `405`. |

## Assistant

[The assistant](assistant.md) has the rules and limits.

| Route | Request | Answer |
|---|---|---|
| `POST /api/assistant` | `{question, history}` | `202 {run_id}`. `400` for an empty or too long question, `429` while one runs or past the hourly limit, `503` when every agent slot is busy. |
| `GET /api/assistant/<run_id>` | | `200 {state: "running"}`, `{state: "done", answer}` or `{state: "failed", error}`; `404` once not kept. |
