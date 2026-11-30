# Accounts, roles and attribution

**Summary.** A factory used by a team can know who is acting: people sign in with GitHub, each has a role, and every write records who made it, down to the landed commit. This page is the overview, the owner of how a caller is recorded (attribution), and the way to turn accounts on. The role table is in [Configuration](configuration.md#accounts); API tokens are in [API tokens](api-tokens.md); the limits of the model are in [SECURITY.md](../SECURITY.md#accounts-roles-and-tokens).

## The three ways to call

| Way | Who it is | Role |
|---|---|---|
| `FACTORY_TOKEN`, or the token init stored | The factory's single user. | `admin` |
| A session | A person who signed in with GitHub (accounts on). | Their own: `viewer`, `approver` or `admin`. |
| An API token | A person or an automation, made by an admin. | The token's own. |

Roles are checked on every route: [the table](configuration.md#accounts). The default is no access.

## Attribution

Every approval, request for changes, comment, answer, setting change, schedule edit, file or workflow save, attachment, pause, undo, ship and any other write records who made it, in the issue's history and thread, in Activity and in the ledger. The name depends on the caller:

| Caller | Recorded as |
|---|---|
| A session | The GitHub login. |
| An API token | The login it was made for, else the token's name. This holds with accounts on or off. |
| `FACTORY_TOKEN`, accounts on | `token`. |
| `FACTORY_TOKEN`, accounts off | `human`, as before accounts existed. |

A login or token name that is also a name the factory uses for its own work (`build`, `agent`, `factory`, `human` and the like) is recorded as `user:<name>`, so nobody passes as a step. Names are cut to letters, digits and `._@-`, at most 64 characters. Entries made before this stay as they were, `human` included.

The landed commit keeps Jaiph Factory as author and committer. When a person approved the patch, it gets one trailer, `Approved-by: <name>`, from the last approval in the issue's history: the login, the token's name, `token`, or `human` for a factory with only a token. A login that equals a name the factory uses for itself (such as `human` or `build`) is written `user:<login>`, in the history and in the trailer, so it never reads as a token-only factory. The name is one word, so a login or token name cannot add a trailer line or a header. When the gates approved the patch, there is no trailer ([the commit](contract.md#conventions)).

The code is `server/core/actor.mjs`; `server/http/index.mjs` works out the caller once per request and every route passes it on. A test lists the routes from the source of `server/http/` and fails for one that is neither covered nor marked a read, so a new write cannot go unattributed.

## Turning accounts on

1. Create the OAuth app and add `accounts` to `factory.json`, with yourself under `users` as `admin` (the steps are below).
2. Restart and sign in with GitHub. The first admin is that login.
3. Make API tokens for the people and automation that call the API; hand `FACTORY_TOKEN` only to other factories ([authentication between factories](factory-auth.md)).

Set up the OAuth app:

1. On GitHub, open Developer settings, OAuth Apps, New OAuth App (your account's or the organisation's).
2. Set the callback URL to the one Settings shows under Sign-in: `http://127.0.0.1:7433/api/auth/github/callback` on this machine, or `https://<your host>/api/auth/github/callback` on a server. GitHub accepts the loopback address with any port.
3. Put the Client ID in `accounts.github.client_id`. Put the client secret in `FACTORY_GITHUB_CLIENT_SECRET` or in the file `github-client-secret` in the state directory, never in `factory.json`.
4. The factory asks for `read:user`, and `read:org` only when `teams` is set. An organisation that restricts OAuth apps must approve this one.
5. Restart and choose **Sign in with GitHub**. The first admin is a login listed in `users`.

A parent factory reaches a child with the child's factory token (or with no token when the child is open); only those calls may send `via: "parent"` and are recorded as `parent`, shown in the trailer as `Approved-by: parent factory`. If a parent is given a scoped API token for a child instead, its actions are recorded under that token's name. Any other caller sending `via` is still served and recorded under their own login.

A factory with only a token works as before: one admin, history says `human`, commits say `Approved-by: human`. Turning accounts on changes who is recorded from then on and nothing recorded earlier.
