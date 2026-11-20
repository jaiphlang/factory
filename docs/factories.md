# The tree of factories

**Summary.** A factory can have child factories it delegates to and one parent above it. The **Factories** tab (`g a`) shows that whole tree as a nested list, from the top parent down to the deepest child, with what each factory is doing now. You can start and stop this factory's own children, and open any factory in a new tab. This page is the owner of the tab, its stages, and the start and stop rules.

Children are configured as described in [Configuration](configuration.md); delegating issues to them is in [the pipeline](pipeline.md#delegating-to-a-child-factory).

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

## The parent

A factory shows the tree above itself only when its `factory.json` names its `parent`: the parent's `url` and, if the parent has a token, `token_env`, the name of the environment variable that holds it. The rules are those of a child (see [Configuration](configuration.md)). The parent is only read, to draw the tree; it is never started or stopped from below. A parent that does not answer is shown as Stopped above this factory.

## The API

- `GET /api/factories` returns `{ tree, instance }`. `tree` is the top node; each node has `name`, `id` (the parent's id for it), `url`, `stage`, `working` (an agent is at work), `detail`, `reachable`, `error` and `children`. `instance` is the random id of the factory that answered, which its own node carries too; it changes on restart. `?down=` and `?up=` limit the levels followed below and above (8 each by default).
- `POST /api/factories/<child id>/start` and `/stop` start or stop a child and return its node as `{ child }`. A refusal is a 409 with the reason.

Both go through the same guards and token as every other call ([Configuration](configuration.md)). A factory asks its children for `GET /api/factories` and calls `POST /api/pause` on them, with each child's token; it asks its parent for the tree with the parent's token. What another factory sends back is reduced to the fields above, and an address that is not `http` or `https` is dropped.
