# Decision: authentication between factories

**Summary.** This page records how a parent factory and its children should prove who they are to each other. Today each side calls the other with the other's `FACTORY_TOKEN`: the human admin token, sent as a bearer header, with no scope. Recommendation: give each factory an Ed25519 key pair, sign every call between factories, and pin each peer's public key with a role that limits what it may call. The human token stays for humans only. Migrate in the five phases at the end. Each phase is high risk. Status: proposed, experimental. Nothing in the factory changes until a maintainer reviews this page and files the follow-up issues.

How the tree works today is owned by [the tree of factories](factories.md). The token keys are in [Configuration](configuration.md); why a child's token is named as `token_env` is in [child tokens](factories.md#child-tokens). Delegation is in [the pipeline](pipeline.md#delegating-to-a-child-factory).

## What happens today

These facts come from the code:

- **One token does everything.** The API accepts the [UI token](configuration.md#the-ui-token) (`FACTORY_TOKEN`, or the one `init` stores in the state directory) as a bearer header or as the cookie that `POST /api/login` sets ([server/http/index.mjs](../server/http/index.mjs) `authorized`). Any holder can do everything a human can: approve plans and patches, change settings and policy, approve workflow edits. A factory off loopback must have this token. On loopback it can be turned off (`FACTORY_TOKEN=off`, or an install from before init stored one), and then the API accepts any request that passes the Host and Origin guards: the `Host` header must match (stops DNS rebinding), cross-origin requests are refused, and writes must be JSON. A non-loopback bind requires a token.
- **The parent holds each child's admin token.** `request()` ([server/factory/remote.mjs](../server/factory/remote.mjs) `request`) sends the child's token from `token_env`, or from a token added on the Factories tab and kept in the ledger's `state.json`. The parent needs only a few calls: `POST /api/issues`, the issue, progress and run reads, `GET /api/factories`, `GET /api/children/...` and `POST /api/pause`. The token still grants the rest of the child's API.
- **The child holds its parent's admin token.** A child that names its `parent` sends the parent's token only to draw the tree (`GET /api/factories`). With that token, a compromised child has full control of its parent.
- **The child cannot tell its parent from a human.** An ordinary delegated issue arrives as `source: "api"`, the same as any API client ([server/factory/delegate.mjs](../server/factory/delegate.mjs) `delegate`, the `POST /issues` call). It is trusted input on the child and can land without a human there. An audit finding is sent as its `audit:` source, so the child keeps the human gate; a child that does not keep that mark is refused. This is why the parent refuses to delegate an issue that includes untrusted text ([server/factory/delegate.mjs](../server/factory/delegate.mjs) `delegate`, the untrusted-input check). Only the parent enforces that rule. The child has no way to check it.
- **Secrets cross between operators.** To add a child, someone copies the child's admin token to the parent's operator. A token in `token_env` is removed from the worker's environment ([server/workers/commands.mjs](../server/workers/commands.mjs), the token_env strip in the worker environment). `state.json` is not mounted into the agent container. In host mode, agents can read both.
- **Revoking a link costs the humans their token.** The only way to cut off a parent is to change the child's token (`FACTORY_TOKEN`, or its stored token file). That logs out every human and every other caller.
- **No replay protection, TLS optional.** A bearer header that someone captures stays valid until the token changes. Nothing requires `https` for a non-loopback child. `redirect: "error"` keeps the token from following a redirect.

## Threat model

What we protect: each factory's ledger, clone, settings and gates, and the rule that untrusted text never reaches a factory as trusted input.

- **An untrusted child.** A child can be compromised or run by someone else. It must not act on its parent beyond answering the parent's calls. Its answers are already data: they are reduced to known fields, addresses that are not `http` or `https` are dropped, and a "done" child issue only moves the parent issue to Review, where a human decides. The gap today is the parent's admin token that the child holds.
- **An untrusted parent.** A parent can be compromised, or run by a team the child's operator does not control. It can file issues that the child trusts, and it can pause the child. It must not reach the child's settings, gates or workflow edits. The child's operator must be able to make every issue from that parent need a human.
- **A leaked credential.** A credential can leak from an environment variable, `state.json`, a log, a proxy, or an agent in host mode. A leak must give only one link's role, must be revocable without touching other links or humans, and must not be replayable once it is rotated.
- **The network.** On the path between factories, an attacker can read and change traffic unless TLS is in use. A plaintext bearer token can be stolen and replayed. A request or answer can be changed in transit.
- **Untrusted issue text.** Authentication proves who sent a call. It does not prove that the text in it is safe. The rule in [the pipeline](pipeline.md#delegating-to-a-child-factory) stays: an issue with untrusted input is never delegated as trusted. This decision does not relax it. It lets a child mark everything from a parent as untrusted.

Out of scope: humans logging in to the UI (they keep the UI token), agents (they never get a peer's address or credential, see [isolation](isolation.md)), and the token between the control plane and `jaiph serve`.

## Option A: scoped bearer tokens per link

Each link gets its own random token, separate from `FACTORY_TOKEN`. The receiver issues it and stores only its hash. The token is bound to a role: *parent* (the calls listed above) or *child* (`GET /api/factories` only). The sender keeps it in `token_env` or `state.json`, as today.

- **Key storage.** The secret exists on both sides. The receiver keeps a hash. The sender keeps the token in plain text where the control plane can read it.
- **Rotation.** The receiver issues a second token, the sender switches, and the receiver deletes the old one. The new secret has to travel between operators again.
- **Revocation.** Delete the hash on the receiver. Other links and humans are not affected.
- **Replay.** A captured token works until it is revoked. Only TLS prevents capture.
- **Transport.** TLS is required off loopback, because the token is the whole proof.
- **Answers.** Without TLS, the parent cannot tell a real child's answer from a forged one.
- **Cost.** Small: a token table, a role check in `authorized`, and a field in the add-child form.

## Option B: signed requests with public keys

Each factory has an Ed25519 key pair. Node's `node:crypto` signs and verifies Ed25519 with no dependency. The receiver pins the sender's public key with a role. Every call between factories carries a signature, and every answer to one is signed by the receiver.

- **What is signed.** One line per field, in this order: a version tag, method, path with its query string, sha256 of the exact body bytes, the receiver's key fingerprint, the time in Unix seconds, and a random nonce. Headers `x-factory-key` (the sender's fingerprint), `x-factory-time`, `x-factory-nonce` and `x-factory-signature` carry them. The answer is signed over its status, the body hash and the request's nonce, so an answer cannot be replayed for another request. The receiver is named by its fingerprint, not its Host header, so a reverse proxy can rewrite the host. This is a small fixed form modeled on RFC 9421 (HTTP Message Signatures), not a full implementation.
- **Key storage.** The private key is a `0600` file in the state directory, outside `handoff/`, so it is never mounted into the agent container. It is never returned by the API or logged. The receiver stores only public keys. They are not secret, so they can live in `factory.json`, where each change is a reviewed commit. A patch that touches `.jaiph/` is already refused for ordinary issues. In host mode an agent can read the key file, as it can read today's tokens.
- **Rotation.** The sender makes a new key. The receiver pins both keys, the sender switches, and the receiver unpins the old one. Only public keys move between operators.
- **Revocation.** Unpin the key on the receiver. Other links and humans are not affected. A factory whose private key leaked makes a new key, and its peers re-pin it.
- **Replay.** The receiver refuses a time more than 60 s away from its own clock, and a nonce it has already seen in that window. After a restart it refuses times before it started, so the in-memory nonce cache is enough. Clocks must be in sync. The error gives the difference in seconds.
- **Transport.** TLS stays required off loopback for privacy. Issue text and run data are confidential. Integrity and peer identity no longer depend on TLS, so a self-signed or proxy-terminated certificate does not weaken them.
- **Cost.** Larger: getting the signed form exactly the same on both sides, the clock window, the nonce cache, and a key file to back up.

Also considered: **mutual TLS.** It gives the same identity on the wire. But the factory does not terminate TLS itself today, operators put it behind proxies that terminate TLS, and certificate issuing and renewal are more to run than a pinned key. Rejected.

## Comparison

| | A: scoped tokens | B: signed requests |
|---|---|---|
| A leak at the receiver | Hashes only | Public keys only |
| A leak at the sender | That link's role, until revoked | That link's role, until unpinned |
| Secret travels between operators | Yes, on every add and rotate | Never |
| Replay of a captured call | Until revoked | Within 60 s, once (nonce) |
| Answer authenticity without TLS | No | Yes |
| Peer list in `factory.json` | No (secret) | Yes (public) |
| Code and failure modes | Few | More: signed form, clocks |

Scoping by role is the large gain, and both options give it. B is recommended because no secret crosses between operators, a captured call cannot be replayed, answers are authenticated, and the peer list can be a reviewed part of `factory.json`.

## Recommendation

Adopt option B. Separate peer credentials from the human `FACTORY_TOKEN` and scope each pinned key to one role:

- **Parent role** (pinned on the child): `POST /api/issues`, `GET /api/issues` and `/api/issues/<id>`, `GET /api/progress`, `GET /api/runs` and `/api/runs/<key>`, `GET /api/factories`, `GET /api/children/...` and `POST /api/pause`. Any other path is a 403 that names the role.
- **Child role** (pinned on the parent): `GET /api/factories` only.
- **Trust** on a parent link: `full` (the default) or `review`. With `review`, the child marks every issue from that parent untrusted, so it never lands without a human there ([pipeline](pipeline.md)). Every issue from a parent records `source: "parent:<id>"`, which the child's UI shows.

**Effect on the Factories tab** (the expert profile of the ui-density skill). In **Child factories**, the `token set` / `no token` chip becomes one auth chip: `signed`, `token (legacy)` or `unauthenticated`. Its tooltip gives the key fingerprint. A full key is never shown in the list. **Add a child** asks for the child's public key in place of its token. This factory's own fingerprint and a Copy button sit inside that same collapsed form, so its operator can send the key to the other side. The child pins its parent's key in `parent.public_key` in `factory.json`, next to the parent's `url` as today. Verification errors use the existing error line: "child web refused this factory's signature: key not pinned there", "clock differs by 94 s". No group is added, and nothing new shows until the form is opened.

**Effect on the control API.** `GET /api/identity` returns `{ public_key, fingerprint }` behind the same guards and human token. Adding a child takes `public_key` in place of `token`. `children[]` and `parent` in `factory.json` take `public_key` and, for the parent, `trust`. The answers of `GET /api/factories` and `GET /api/children` gain `auth` per node (`signed`, `token`, `none`).

## Existing links

- **Links with a token.** They keep working, shown as `token (legacy)`, until phase 5. Pinning a key switches the link to signatures, and from then on the bearer is never sent on that link, so a downgrade is impossible. An older child that has no `GET /api/identity` stays on its token until it is upgraded.
- **Links without a token** (loopback, a peer with `FACTORY_TOKEN=off` or no token). They keep working, shown as `unauthenticated`. After phase 5, such a link needs `"auth": "none"` in `factory.json`, which is accepted only for a loopback URL. A non-loopback link with no key is refused at load, and the error names the link.
- **A token added on the Factories tab** stays in `state.json` until phase 5 removes it. Removing a link clears the token, as today.

## Follow-up issue drafts

Safety uses the triage scale (1–10, [pipeline](pipeline.md)). Each draft changes who may call what, so each is rated 3 or lower and none skips plan review.

1. **Factory identity key. Safety 3.** At start, make an Ed25519 key in the state directory (`0600`, outside `handoff/`) if there is none. Add `GET /api/identity` and the fingerprint with Copy on the Factories tab. Done when tests prove the key is never in an API answer, a log, the worker environment or a mount, and the owner pages ([factories](factories.md), [configuration](configuration.md)) say so.
2. **Verify signed calls with roles. Safety 2.** Pin `public_key` on `children[]` and `parent`, check the signed form, the 60 s window and the nonce, and apply the role allowlist in `server/http`. The human token is unchanged. Done when tests refuse a replayed nonce, a stale time, an unpinned key, a changed body, and a path outside the role, and accept a correct call.
3. **Sign outgoing calls and check answers. Safety 3.** In `remote.mjs`, sign the call when the peer's key is pinned, never send a bearer then, and refuse an unsigned or wrongly signed answer. The add-child form takes a public key, and each row gets the auth chip. Done when a parent and a child in `test/` delegate, poll, read and pause with no token set.
4. **Issue provenance and `review` trust. Safety 3.** Record `source: "parent:<id>"` on issues a parent files. With `trust: "review"`, mark them untrusted. The parent's refusal to delegate untrusted issues stays. Done when a test shows a `review` parent's issue held for a human on the child, and the [pipeline](pipeline.md) page says so.
5. **Retire tokens and unauthenticated links. Safety 2.** First, warn on the tab and in Activity for every `token (legacy)` and `unauthenticated` link, through one release. Then refuse `token` and `token_env` on links. Accept `"auth": "none"` only for loopback URLs. Move any token left in `state.json` out with a logged notice. Done when loading an old `factory.json` gives one clear error per link and the docs no longer describe peer tokens.
