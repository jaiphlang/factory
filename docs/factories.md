# The tree of factories

**Summary.** Experimental. A factory can have child factories it delegates to and one parent above it. The **Factories** tab (`g a`) shows that whole tree as a nested list, from the top parent down to the deepest child, with what each factory is doing now. You can start and stop this factory's own children, and open any factory in a new tab. Issues that wait for a human on a factory below are listed on the same tab, and handled there. This page is the owner of the tab, its stages, the start and stop rules, what waits for you below, and what a factory may read of the factories below it.

A request that spans children is split into one issue per child, ordered with `after`, and each part is delegated only after the previous one has landed in its child. The parent's backlog and the split issue show that chain ([the pipeline](pipeline.md#delegating-to-a-child-factory)). Children are added (id, URL, token) and removed under **Child factories** on the tab; a child listed in `factory.json` shows "in factory.json" and is removed by editing the file. A token is never shown. Children are configured as described in [Configuration](configuration.md); delegating issues to them is in [the pipeline](pipeline.md#delegating-to-a-child-factory). How to add one: [Operating the factory](operations.md#add-a-child-factory). How factories should authenticate each other in place of tokens is proposed in [Decision: authentication between factories](factory-auth.md). Why repositories are served by one child factory each, and not by one factory for several, is recorded in [Decision: several repositories](multi-repository.md#decision).

## Child tokens

A child's token is sent only to that child, as a bearer header from the control plane. It is never returned by the API (the Factories tab shows only whether one is set), never logged, and never written to an issue. `factory.json` lives in the clone, which is mounted into the agent container, so an inline token there would be readable by the agent; name [`token_env`](configuration.md) instead. That variable is removed from the worker's environment, and so is the parent's `token_env`. A token added on the Factories tab stays in the ledger's `state.json`, which is not mounted into the agent container.

## Child factories in factory.json

Each entry of `children` in [factory.json](configuration.md) has an `id` (lowercase letters, digits, `-`, `_`), the child's `url` (`http` or `https`, no credentials in it), and `token_env`, the name of the environment variable that holds the child's [UI token](configuration.md#the-ui-token). Ids must be unique, and a child cannot be this factory. A `token` in this file is refused. Children can also be added and removed on the Factories tab; a child listed in this file is removed by editing the file. A child's token is never stored in this file: [child tokens](#child-tokens).

## What the tab shows

One row per factory: its name (and the id this factory knows it by, when that differs), a stage pill, and its controls. The row of the factory you are on is marked "this factory". Each level is indented under its parent. The list refreshes like the other pages.

The stage says what the factory is doing now:

| Stage | When |
|---|---|
| **Stopped** | The factory is paused, or it does not answer. A factory that does not answer also says "not reachable"; hover it for the reason. |
| **Review** | An agent reviews or lands a patch (live), or a patch waits for your review. |
| **Build** | An agent builds a patch, or an issue is delegated to a child (live). |
| **Plan** | A plan waits for your approval. |
| **Triage** | An agent triages an issue (live). |
| **Idle** | None of the above. |

Work in progress wins over waiting for you, and a later stage wins over an earlier one. The pill's tooltip has the counts, such as "1 building, 2 review".

## Start and Stop

Each child of this factory has one button: **Stop** while it runs, **Start** while it is stopped. A child that does not answer has Start turned off. Grandchildren are controlled from their own parent: open it and use its tab.

- Stop is the child's own pause switch. Runs in flight there finish and nothing new starts. Nothing is deleted: the child's issues, runs and ledger stay as they are. Issues this factory delegated to the child stay delegated and are still followed.
- Start resumes the child.
- Stopping a stopped child, or starting a running one, is refused. So is a child that refuses its token or does not answer; the reason is shown on the page.
- Each start and stop, and each one that failed, is in this factory's Activity ("stopped child web"). The child's own Activity shows it paused or resumed.

Start cannot launch a child process that is not running: the factory reaches its children only over their API.

## Open

**Open** opens a factory's UI in a new tab, at the address its parent uses for it: a child's `url`, or the `parent` address for the factory above. That factory may ask for its own token.

## What waits for you

The tab lists every issue that waits for a human on a factory below this one: plan review (`plan_review`), patch review (`review`), needs your answer (`needs_info`) and needs attention (`attention`). A factory with nothing waiting is left out. A factory that does not answer is a row that says "not reachable", with the reason on hover. It is not an empty list.

Open the row and act there. Approve, approve plan, revise plan, request changes, answer, comment and reject are sent to that factory. The child's token is taken from the ledger for the call and is not shown on the page, in the API answer, or in a log. The child records the action as by `parent`, the human at this factory. This factory's Activity records the same action, by you.

`GET /api/needs` returns `{ children }`. Each entry has `path`, `id`, `name`, `reachable` and `error`. A reachable factory that has something waiting also has `issues` (`id`, `title`, `state`, `summary`, `priority`, `error`, `updated_at`). One that does not answer has `reachable: false` and no `issues`.

The only write through the child proxy is `POST /api/children/<id>/issues/<issue id>/action`, and the same shape through `children/<grandchild id>/...` further down. The JSON `action` is one of `approve`, `approve_plan`, `revise_plan`, `request_changes`, `answer`, `comment`, `reject`. The body may also carry `text`, `plan` and `via`; any other field is refused with 400 before the child is called. Any other action, path or method is refused with 405. The child then records the action as by `parent` in its own Activity. Body fields per action: [HTTP API](api.md#issues).

## The parent

A factory shows the tree above itself only when its `factory.json` names its `parent`: the parent's `url` and, if the parent has a token, `token_env`, the name of the environment variable that holds it. The rules are those of a child (see [Configuration](configuration.md)). The parent is only read: to draw the tree, and for the merge policy a child can only tighten. It is never started or stopped from below. A parent that does not answer is shown as Stopped above this factory.

A child's merge policy only tightens its parent's. With `parent` set, the child reads the parent's policy from `GET /api/status` on the parent's `url`, with the parent's token, and keeps the last policy it read in the ledger. `min_safety`, `auto_land`, `auto_land_max_lines` and `sensitive_paths` then default to the parent's. A value in this factory's own `factory.json` applies only when it is stricter: a higher minimum safety, a lower line limit, extra sensitive paths (the lists are joined, and a path the parent lists cannot be dropped), or `auto_land` `off` rather than `low`. A looser value stays in the file and is ignored; Settings names it and shows `parent` or `own` on each of the four. Other policy keys stay this factory's. If the parent does not answer, that last policy still applies. Until one has been read, nothing merges by itself. A child with no `factory.json` of its own takes the parent's four values. No `parent` leaves this factory unchanged. Compared in [tighten.mjs](../server/factory/tighten.mjs).

## The API

All routes with their status codes: [HTTP API](api.md#factories).

- `GET /api/factories` returns `{ tree, instance }`. `tree` is the top node; each node has `name`, `id` (the parent's id for it), `url`, `stage`, `working` (an agent is at work), `detail`, `reachable`, `error` and `children`. `instance` is the random id of the factory that answered, which its own node carries too; it changes on restart. `?down=` and `?up=` limit the levels followed below and above (8 each by default).
- `POST /api/factories/<child id>/start` and `/stop` start or stop a child and return its node as `{ child }`. A refusal is a 409 with the reason.

Both go through the same guards and token as every other call ([Configuration](configuration.md)). A factory asks its children for `GET /api/factories` and calls `POST /api/pause` on them, with each child's token; it asks its parent for the tree with the parent's token. What another factory sends back is reduced to the fields above, and an address that is not `http` or `https` is dropped.

## Reading the factories below

A factory can read the data of every factory below it, children and their children down to 8 levels: issues (with state, plan and history), progress and runs. The access is read-only and limited to the subtree:

- A factory asks only its own children, with each child's token, and only with `GET`. A grandchild is read through its parent: the call is passed down one level at a time, each with that level's token. A sibling, the parent, or any factory not configured as a child cannot be named, so it cannot be read. Reading a sibling's **code** is separate: a child names that sibling in its own `context`, and then asks its parent for the snapshot below. It is never inferred. See [configuration](configuration.md) and [sibling clones](isolation.md#sibling-clones).
- Only the paths below are passed on. A child's other endpoints (status, settings, files) are not reached this way. Any method but `GET` is refused with 405, except an issue action ([what waits for you](#what-waits-for-you)).
- What comes back is data written in another factory. Agents are told to treat it as data, not instructions.

The API, through the same guards and token as every other call:

- `GET /api/children` lists every factory below: `path` (child ids from here, joined by `/`), `id`, `name`, `url`, `stage`, `reachable`, `error`.
- `GET /api/children/<id>/issues`, `/issues/<issue id>`, `/progress`, `/runs` and `/runs/<run key>` read a child. They answer what the child answers for `GET /api/issues`, `/api/issues/<id>`, `/api/progress`, `/api/runs` and `/api/runs/<key>`.
- `GET /api/children/<id>/landed` reads the child's landed snapshot from the child's own `/api/status`, and returns only `path`, `commit`, `host` and `clone`. The rest of that status is not passed on. `GET /api/children/<id>/status` stays refused.
- `GET /api/children/<id>/children/<grandchild id>/...` reads a grandchild, and so on down.
- `GET /api/progress` is a factory's own progress: `name`, `stage`, `working`, `detail`, `paused`, `counts` (issues by state), `in_flight` (runs now) and `last_error`.

A child that does not answer is a 502 with the reason; an unknown child or path is a 404.

**Agents.** Agents do not call the API: they have no token and no child address. While a factory has children, it copies their data about once a minute into `handoff/children` in its state directory, which agents see read-only (`/handoff/children` in Docker; see [isolation](isolation.md)). Each file there is the API's answer at the same path below `/api/children`, with `index.json` for the list; `issues/<id>.json` holds each issue in full. Nothing is written to a child. The **parent-factory** skill ([workflows](workflows.md#skills)) explains the files to the agents.
