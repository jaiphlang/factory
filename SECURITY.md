# Security

This page is for someone deciding whether to run the factory, and how to report a hole. What each isolation mode does is owned by [Isolation](docs/isolation.md). The UI token is owned by [Configuration](docs/configuration.md#the-ui-token).

## What the sandbox protects

With `--isolation docker` (the default when Docker is running):

- Agents run in a container as your uid, with a read-only root filesystem, no capabilities, and `no-new-privileges`.
- The repository is mounted **read-only**. Agents write only a scratch directory, the run journal, and `/tmp`.
- Scripts that commit (`land`, `sync`, `undo`, `save_files`) run on the host in a second worker that has no Claude credential. The container has no way to commit, and the commit scripts have no key.

With `--isolation host` (the default without Docker) there is no sandbox: agents run as you. The patch rules still apply.

SSH workers are experimental and not offered. Isolation is `docker` or `host`.

## What it does not protect

- **The container has outbound network access.** Agents need the model API, and check commands usually need a package registry.
- **The Claude credential is visible to the agents.** That is inherent.
- **A prompt-injected agent can still write a bad patch.** The guardrails, the reviewing agent, and your review are the defence; none is a proof.
- **The container shares the host kernel.**
- **Write-back to a public tracker.** The rule holds per issue. An issue with an untrusted origin (an author not in `trusted_authors`, or a trusted issue that inherited an untrusted mark) gets only a fixed sentence for how it ended, never agent text, so untrusted input cannot steer repository or host content onto the tracker. A trusted issue with no untrusted mark includes the agent's summary, clipped to 1500 characters.

## Updates

Every update path makes one check: the release's manifest, `release.json`, must be signed by a key pinned in `release/keys.json` of the running factory, with both Ed25519 and ML-DSA-65. The manifest names the commit, the npm tarball's sha512 and the worker image's digest, so a factory installs only those bytes. The private keys stay on the maintainer's machine, never in CI, so a stolen GitHub or CI credential cannot make a release that factories install ([signing a release](docs/releases.md#signing-a-release)). A missing, malformed or unsigned manifest refuses the update.

An automatic update is off unless `auto_update` is `"patch"` in `factory.json`. It applies only a newer patch, when idle, and only when the tag peels to the commit the signed manifest names. It then moves to that exact commit. No network refuses the update ([Automatic patch updates](docs/updating.md#automatic-patch-updates)).

## The UI token

`jaiph-factory init` (and `demo`) stores a random token in the state directory, never in `factory.json` or the repository. Every API call needs it. The bind stays loopback (`127.0.0.1`) unless `FACTORY_HOST` says otherwise.

- `FACTORY_TOKEN` set to a value wins over the stored token.
- `FACTORY_TOKEN=off` runs without a token, on loopback only, and logs a warning. The UI shows a banner.
- An install from before init stored a token keeps working, with a warning and a banner to set one.

A non-loopback bind requires a token.

## Accounts

With `accounts` in `factory.json`, people sign in with GitHub and get a role (viewer, approver or admin) that every route checks; any write the role table does not name needs admin. Sessions are in memory with an `HttpOnly`, `SameSite=Lax` cookie (`Secure` over https), the sign-in state is single-use and bound to the browser, and a role is checked again on every write. The OAuth client secret comes from the environment or the state directory, never `factory.json`. `FACTORY_TOKEN` stays an admin for calls between factories. Setup and limits: [Configuration](docs/configuration.md#accounts).

## API tokens

Admins can make API tokens for a person or for automation, each with a role and an expiry. The value is 32 random bytes, shown once; only its SHA-256 is stored, in `api-tokens.json` in the state directory (owner-only), and a lookup compares in constant time. A revoked or expired token is `401`, no list or status answer contains a value, and tokens are separate from the keys between factories. [API tokens](docs/api-tokens.md).

## File browsing

`GET /api/files` and `GET /api/files?path=` read only inside the factory's clone. A symlink under `.jaiph/` or the workflows directory that resolves outside the clone is refused the same way as a missing file, and the tree listing does not follow it out. Path checks for saves are unchanged.

## Drop folder

The drop folder reads only a regular file in that folder. A symlink is left in place and not read, wherever it points ([Ways in](docs/intake.md#every-way-in)).

## Accounts, roles and tokens

The model: a caller is the factory token (an admin), a signed-in person, or an API token; each route needs a role, and a write the role table does not name needs admin ([Accounts](docs/accounts.md), [Configuration](docs/configuration.md#accounts)). Every write records who made it, and the landed commit gets an `Approved-by` trailer with that name, cleaned to one word so it cannot add a trailer or a header. Its limits:

- **Attribution is not a signature.** The history and the trailer are written by the factory from the credential it was shown. Anyone with write access to the ledger or the repository can change them, and `Approved-by` is not a Git signature.
- **`FACTORY_TOKEN` is shared.** Everyone who holds it is one admin, recorded as `token` (accounts on) or `human` (accounts off). Give people their own sign-in or API token if you need to tell them apart.
- **Sessions are in memory, and a revoked token stops at the next call.** A role taken away stops writes at once, and reads within a minute. A restart signs everyone out.
- **The role is the only gate.** An approver can approve a patch that merges into your branch. Keep `admin` to the few who may change settings, workflows and tokens.
- **A parent's person is not named.** An action a parent factory forwards is recorded on the child as `parent`.
- **No other identity provider yet.** GitHub is the only one; OIDC is not offered.

## Reporting a vulnerability

Report privately through [GitHub Security Advisories](https://github.com/jaiphlang/factory/security/advisories/new). Do not open a public issue for a vulnerability.

Include what you found, how to reproduce it, and the factory version (`/api/status`, or the Help page).
