# CI and releases

**Summary.** Every pull request runs the tests, the workflow tests, a chaos run on each ledger backend, a secret scan of the full history and a build of the worker image. Pushing a `v*` tag runs the same checks, then builds and publishes the worker image, attests it, creates the GitHub release with notes from [CHANGELOG.md](../CHANGELOG.md), and publishes the npm package when the tag, CI and that attestation agree. CI publishes releases; nobody builds one by hand, and the release workflow never commits to the repository.

## The version

The version lives in `package.json` and nowhere else. The server reads it once at start (`FACTORY_VERSION` in `server/workspace/config.mjs`); `/api/status` returns it as `version`, and the UI shows it in the footer and on the Help page.

## CI on pull requests

[.github/workflows/ci.yml](../.github/workflows/ci.yml) runs on every pull request and every push to `main`:

| Job | What it checks |
|---|---|
| `npm test and jaiph test flows` | `npm ci`, then `npm test` with the Postgres ledger tests run against the runner's own PostgreSQL (over its socket, no password), then `jaiph test flows`, with Node 22 and the Jaiph version the worker image is built on. |
| `Chaos on the … ledger` | `npm run chaos -- --seed 777` on files, SQLite and Postgres ([chaos run](chaos.md)). |
| `Secret scan` | [secret-scan.yml](../.github/workflows/secret-scan.yml): gitleaks over every commit, with [.gitleaks.toml](../.gitleaks.toml). |
| `Build the worker image` | `docker/Dockerfile` builds; nothing is pushed. |

The rules every workflow keeps, checked by `test/release.test.mjs`:

- Every action is pinned by its 40-character commit SHA, with the release tag in a comment. To bump one, resolve the new tag to its commit and change both.
- `permissions` are set at the top and widened per job only where a job needs it. The only credential is the built-in `GITHUB_TOKEN`; no workflow runs on `pull_request_target`.
- The Jaiph version CI installs matches the `jaiph-runtime` tag in the Dockerfile.

**The secret scan.** gitleaks is downloaded from its release and checked against a pinned SHA-256. Its default rules apply, with narrow allowlists in `.gitleaks.toml`: the exact fake credentials of the redaction and assistant tests, and, on the `generic-api-key` rule only, the file digests in `.jaiph/factory/shipped.json` and the `<name>-secret-9f3a2c1b` placeholders of the ship, schedule, and secret-scan tests, each limited to named files. A path goes on the rule it silences, never in a global allowlist: under `gitleaks dir` a global one skips the whole file, so a real key beside the placeholder would pass. A new false positive gets an entry of the same shape, with a description saying why the value is not a secret.

## Cutting a release

The human does this; everything after the tag is CI.

1. Set the version in `package.json` and add its section to `CHANGELOG.md` (`## 0.2.0`), in one pull request. Anything an owner has to do by hand goes under `### Manual steps` in that section, and a breaking change under `### Breaking` ([upgrade.json](#upgradejson-of-a-release)).
2. Check the notes: `bin/release notes` prints exactly what the release will say, and `bin/release upgrade` prints its `upgrade.json`.
3. After it merges, tag the merge commit and push the tag: `git tag v0.2.0 && git push origin v0.2.0`.

[.github/workflows/release.yml](../.github/workflows/release.yml) then runs:

| Job | Permissions | What it does |
|---|---|---|
| `CI` | read | All of `ci.yml` on the tagged commit. Nothing below runs unless it passes. |
| `Worker image` | packages, attestations | Refuses a tag that is not `v` plus the `package.json` version, a version with no changelog section, or an `upgrade.json` the factory would refuse. Builds the image for amd64 and arm64, pushes `ghcr.io/<owner>/factory-worker:<version>`, writes `worker-image.json` and `upgrade.json`, and attests the image and both files. |
| `GitHub release` | contents | Creates the release for the tag, with the changelog section as notes and `worker-image.json` and `upgrade.json` as assets. A version with a `-` (`0.2.0-rc.1`) is a prerelease. |
| `npm` | id-token | Publishes to npm with provenance when the tag, CI and the attestation agree. A prerelease uses `next`; a stable version uses `latest`. See [npm](#npm). |

## upgrade.json of a release

A factory's Update reads the release's `upgrade.json` ([the file](updating.md#the-file)) and trusts it only through its attestation. `bin/release upgrade` writes it from the tagged tree, compared with the newest release tag before it:

- `migrations`: the numbered migrations in `server/migrations/` that the previous release did not have;
- `workflow_changes`: one line per file under `flows/`, `skills/` or `scorers/` added, changed or removed since then, at most 20;
- `manual_steps`: the items under `### Manual steps` in the version's changelog section;
- `breaking`: true when that section has a `### Breaking` heading with items;
- `upgrades_from`: `UPGRADES_FROM` in [server/workspace/upgrade-manifest.mjs](../server/workspace/upgrade-manifest.mjs). Raise it in the release that can no longer migrate an older factory.

A prerelease has no `upgrade.json`, because Update reads only release versions. The job fetches the whole history so the previous tag is there.

## The worker image of a release

A tagged tree cannot contain the digest of the image built from it, so the digest is published next to it, as the release asset `worker-image.json`:

```json
{ "version": "0.1.0", "image": "ghcr.io/jaiphlang/factory-worker", "digest": "sha256:…", "inputs": "ca386aa1a7e95af5" }
```

`inputs` is a hash of `docker/Dockerfile` (`bin/release image-inputs`); the image carries the same value as its `jaiph-factory.inputs` label.

When `jaiph-factory start` needs the default image under Docker isolation (it is missing, or its label does not match the local Dockerfile), the launcher (`pullReleasedImage` in `server/workspace/release.mjs`):

1. reads `https://github.com/jaiphlang/factory/releases/download/v<version>/worker-image.json`, a plain GET that sends no user data;
2. accepts only an `image` under `ghcr.io/jaiphlang/` with no tag, so the reference it pulls is always `ghcr.io/jaiphlang/…@sha256:…`;
3. uses it only when its `inputs` match the local Dockerfile, so a checkout with a changed Dockerfile never runs an image built from another one;
4. verifies the image's attestation before pulling it: `gh attestation verify oci://<image>@<digest> --repo jaiphlang/factory --cert-identity https://github.com/jaiphlang/factory/.github/workflows/release.yml@refs/tags/v<version>`, which passes only for an image the release workflow of this repository built for this tag;
5. pulls the image by digest, checks its label again, and tags it `jaiph-factory/worker:latest`.

It fails closed. When any step fails (no release for this version, offline, another registry or a tag, another Dockerfile, an attestation that does not verify, `gh` not installed or not logged in, a failed pull) it leaves the local image alone, says why in one line, and builds the image here, as before. Using the release image therefore needs the [GitHub CLI](https://cli.github.com/), logged in. `JAIPH_RUNTIME` skips the release image. An image you chose yourself is never pulled ([isolation](isolation.md#the-worker-image)).

To check a release by hand:

```bash
gh attestation verify oci://ghcr.io/jaiphlang/factory-worker@sha256:… --repo jaiphlang/factory
gh attestation verify worker-image.json --repo jaiphlang/factory
```

The bases in `docker/Dockerfile` are pinned by the digest of their multi-arch index (amd64 and arm64 both), not of one platform's manifest, so the release can build both platforms from them. Keep it that way when you bump them: `docker buildx imagetools inspect <name>:<tag>` prints the index digest as `Digest:`.

## npm

The `npm` job runs after the image is attested and the GitHub release exists. It publishes with provenance and no npm token: trusted publishing uses the workflow's OIDC identity (`id-token: write`). There is no `NPM_TOKEN`.

`bin/release publish-gate` is the decision the job runs. It publishes only when the tag is `v` plus the version in `package.json`, CI passed on that commit, and `gh attestation verify` accepts `worker-image.json` for this tag, signed by this release workflow. Otherwise the job logs the reason and does not publish. A prerelease (a version with a `-`, such as `0.2.0-rc.1`) is `npm publish --provenance --access public --tag next`. A stable version uses `--tag latest`.

What `npm install` gets is the `files` list in `package.json`: `bin/`, `server/`, `web/`, `flows/`, `docker/`, `demo/`, `skills/`, `contract.json`, `LICENSE`, `NOTICE`, `THIRD-PARTY.md`, `README.md`, `docs/` and `factory.config.json`. `factory.config.json` has to be in the package: `init` copies it, and a repository with no `factory.json` is read from it. Tests, `.jaiph` and `.github` are not in the package. Unit tests (`*.test.mjs`) and `fixtures` directories inside `server/` and `web/` are omitted by the `.npmignore` in those directories, because a `files` list replaces a root `.npmignore`. Every `*.test.jh` under `flows/` stays in the package: `init` copies that tree with no filter, and a workflow edit lands only when `jaiph test flows` passes.

**Before a tag should publish,** configure the trusted publisher on npmjs.com for the package `@jaiph/factory` (the npm organization `jaiph` owns the `@jaiph` scope): GitHub Actions, organization or user `jaiphlang`, repository `factory`, workflow filename `release.yml`. Leave the environment empty. The first publish may need to be done by hand, from a checkout of the tag, to create the package. After that, pushing a `v*` tag publishes. A global npm install that the factory's user can write updates itself from the published package after verifying its provenance; any other npm install is told the npm command ([Updating](updating.md#an-npm-install)).
