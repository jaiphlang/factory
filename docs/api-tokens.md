# API tokens

**Summary.** An admin can make API tokens so people and automation call the API with their own revocable credential instead of sharing `FACTORY_TOKEN`. Each token has a role and an expiry. The value is shown once when it is made and is stored only as a hash. This page owns how tokens are made, stored and checked; [Accounts](accounts.md) owns how a call is recorded; the role table is in [Configuration](configuration.md#accounts).

## Making and using a token

In Settings, **API tokens** (admins only; shown when sign-in with GitHub is on) takes a name, whether it is for a user (their GitHub login) or for automation, a role (`viewer`, `approver` or `admin`) and a number of days, 1 to 365. The value, which starts with `fct_`, is shown once: copy it then. The list afterwards has the name, a short prefix, who it is for, the role, the expiry, and **Revoke**.

Send it as `authorization: Bearer <value>` ([the API](api.md#authentication-and-guards)). The call needs the role the [role table](configuration.md#accounts) names for it: a `viewer` token reads and gets `403` on an approval, an `approver` token decides on issues but cannot change settings, and only an `admin` token can list, create or revoke tokens. The API accepts tokens with or without sign-in with GitHub; a factory with only `FACTORY_TOKEN` makes them by calling `POST /api/tokens` with that token.

| Call | Needs |
|---|---|
| `GET /api/tokens` | `admin`: `{tokens: [{id, prefix, name, kind, user, role, created_at, created_by, expires_at, revoked_at}]}` |
| `POST /api/tokens` | `admin`: `{name, kind: "user" or "automation", user?, role, days}` answers the listing entry plus `token`, the only time the value is sent |
| `POST /api/tokens/<id>/revoke` | `admin`: `404` for an unknown id |

A revoked or expired token is refused with `401`, as is any call that needs a role the token lacks, with `403`.

## How they are kept

The value is 32 random bytes, so a plain SHA-256 is enough; the factory stores that hash, never the value, in `api-tokens.json` in the state directory, mode `0600`. A presented token is hashed and compared with every stored hash in constant time. The value is in no list, status, log or Activity entry. A missing or damaged file is an empty store: only the factory token and sign-in then work. At most 200 tokens are kept.

## What they are not

Calls between factories keep their own tokens, unaffected ([authentication between factories](factory-auth.md)). Sessions and `FACTORY_TOKEN` work as before ([Configuration](configuration.md#accounts)).
