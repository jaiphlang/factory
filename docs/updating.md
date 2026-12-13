# Updating the factory

**Summary.** An owner can tell what an update does to their data and how to get back. This page is the owner of versions and `schema_version`, the backups and the five-snapshot rule, the sentences that refuse to start or to update, the three kinds of change (ledger and state, factory.json keys, workflows) with the two-step contract rule, the release manifest `upgrade.json`, and rollback of a release install.

The module that reads the manifest is `server/core/upgrade.mjs`. It reads the file's text. It does not open a path, so a tag that is not yet trusted is never read as code. The release pipeline writes the fields, inside the signed release manifest ([releases](releases.md#the-release-manifest)). The caller checks that signature before it passes `attested: true`. This module does not check a signature.

## Versions

`state/version.json` holds `schema_version` (the ledger and state format) and `factory_version` (the package version that last ran there). A new, empty ledger is stamped with the current schema and that factory version. A ledger that already has data and no `version.json` is schema 0, the oldest supported state. Schema N is the ledger after migration N in [server/migrations/](../server/migrations/). The current schema is the number of those modules.

Start ([server/boot.mjs](../server/boot.mjs)) checks the schema before the workers start. The same schema is left as it is; only `factory_version` is refreshed when this factory last ran. An older schema is snapshotted, then the numbered migrations run in order, each with an idempotent `up` that names what it touches. A second start runs none of them. Opening the ledger any other way refuses an older schema and does not change it. A ledger path that is not named `ledger` keeps `version.json` inside that directory, with the same fields.

## Backups

Before those migrations run, start copies the ledger (including `state.json`) and the clone's `factory.json` into `state/backups/<from>-<to>-<time>/`. Only the last five snapshots are kept. A snapshot that `update.json` still names is kept even past those five, so a release update that is not yet healthy can still roll back.

If a migration fails, that copy is restored, `factory.json` is replaced by renaming a finished temp file, and start refuses. The files are then the ones from before the migration. A newer schema than this factory knows is not snapshotted; the files stay as they are.

The snapshot is of the ledger's folder. A ledger kept in SQLite is the folder's `ledger.db`, so it is copied and restored with it. A ledger kept in Postgres is not in the folder: neither a failed migration nor a rolled-back release puts its rows back, so back it up with the database's own tools before an update ([backups and a lost database](ledger-store.md#backups-rollback-and-a-lost-database)). On a ledger in a database, a rollback's note is in the launcher's output, not in Activity.

A release update takes its own copy first, including `version.json`; see [Rollback](#rollback).

## Refusal messages

Start prints one sentence and does not start:

- A failed migration: `Migration 0002-state-keys failed (disk full), the backup at <path> was restored, and the factory did not start.` The id, the error and the backup path are the real ones. If restoring also fails, the sentence names both errors and says the factory did not start.
- A newer schema: `This ledger is schema 10, which is newer than this factory's schema 9, so the factory did not start.` The numbers are the real ones.
- An unreadable `version.json`: `<path> cannot be read, so the factory did not start.`
- Opening an older ledger other than at start: `This ledger is schema 0, which is older than this factory's schema 9, so it was not opened; start the factory to migrate it.`

An update that cannot proceed prints one sentence and leaves the checkout where it is. The upgrade.json sentences are under [Reading it](#reading-it) and [A factory that is too old](#a-factory-that-is-too-old). A development checkout: `This is a development checkout, so it was not moved to v0.2.0.` A failed rollback names the tag, the reason and the backup path, and does not change the backup.

## Three kinds of change

- **Ledger and state format.** Migrated automatically, with the backup. Today's modules move issues out of the old `proposed` wait (`0001-proposed`) and drop unused policy keys from the ledger's `state.json` (`0002-state-keys`). They send an issue that waited for the old check to the agent review on its patch, the agent review now coming before Integrate (`0006-review-first`; an issue cut off while landing waits for you instead), and turn a stored review's `recommendation` and `verdict_reason` into its `status` and `reason`, `merge` becoming `approve` and `replan` becoming `reject` (`0007-review-status`), and close an open sync-conflict issue, because sync now rebases and resolves a conflict itself (`0008-linear-sync`).
- **factory.json keys.** Renamed or removed keys that still live in the ledger are rewritten there, then folded into factory.json as a Settings save after the workers start, with `Move settings from the ledger into factory.json` in Activity. Keys that remain in factory.json but are no longer read (`policy.auto_update`, `policy.max_drift_minutes`, `policy.build_floor_percent`) stay in the file and are ignored; `build_floor_percent` also logs one line at start. On update, `pull_env` becomes `ship_env`, and `policy.build_floor_percent` and `policy.max_drift_minutes` are removed in one commit. A later one renames `policy.auto_merge` to `policy.auto_land`, `policy.auto_merge_max_lines` to `policy.auto_land_max_lines` and `policy.merge_batch` to `policy.check_batch`; until that file is rewritten, a file with only the old name is still read and the start log says so once ([migrations](#migrations)).
- **The repository's workflows.** Never edited automatically. A release that changes a shipped workflow file shows one notice on the Flows page, with the diff, through the same review as today's notice: open a shipped file from **Compare** as a draft, or **Keep mine**. Nothing is overwritten. The shipped-workflows notice is computed when the Flows page is read and is not a migration: it changes no data.

**The two-step contract rule.** A release that changes a def the control plane calls never removes a required name and adds its replacement in the same release. Make the new def `optional` in one release (and move the old name there too, still exported with the same parameters); remove the old name only in a later release. The factory that lands the change still checks workflows against the contract it is running. The full rule is on [Workflows](workflows.md#the-convention-a-workflow-set-must-keep).

## The file

```json
{
  "version": "0.2.1",
  "upgrades_from": "0.2.0",
  "migrations": ["0001-ledger"],
  "manual_steps": [],
  "workflow_changes": [],
  "breaking": false
}
```

| Field | What it holds |
|---|---|
| `version` | This release, `major.minor.patch`. Each part is 0 to 999999, with no leading zeros. This is the package version, not the git tag: `0.2.1`, never `v0.2.1`. |
| `upgrades_from` | The oldest factory version this release can update. Same shape as `version`, and not newer than `version`. |
| `migrations` | Ids of the numbered migrations this release runs, in order. Each is four digits, a hyphen, then lowercase words and digits, like `0001-ledger` or `0002-factory-json`. The numbers increase. At most 50. An id is at most 64 characters and is not trimmed. |
| `manual_steps` | What a person does by hand. At most 20. Each is one line, at most 200 characters. Text that looks like markup (`<b`, `&amp;`) is refused. Surrounding whitespace is removed; a blank entry is refused. |
| `workflow_changes` | Shipped workflow changes, in the same shape as `manual_steps`. The flows themselves are never edited by an update. |
| `breaking` | `true` or `false`. Nothing else. |

No other key is accepted. A key repeated in the file is refused, and so is a key written with an escape. The file is at most 64 KB (65,536 bytes).

A migration does not by itself stop an automatic update. A manual step, a workflow change, or `breaking: true` does.

What a migration does to factory.json and to the workflows is [below](#migrations). The Flows page notice is separate: it is computed when that page is read and changes no data.

## Reading it

`readUpgradeManifest(text, { attested: true })` returns the manifest. The object and its lists are frozen. It throws `UpgradeError` with one sentence when the file cannot be used:

- The text is missing or blank: `This release has no upgrade.json, so the update is refused.`
- The value is not text, or the file is over 64 KB. Those are refused before the file is parsed.
- `attested` is not exactly `true`, including when the argument is left out: `This release's upgrade.json is not attested, so the update is refused.` The file is not parsed until this is true.
- The text is not a JSON object of the shape above. The sentence names the field and the rule.

## The summary

`upgradeSummary(manifest)` is the two sentences shown before Update.

- A clean release: `0.2.1 upgrades from 0.2.0. An automatic update is allowed.`
- One that waits: `0.2.1 upgrades from 0.2.0. It needs a manual step, so an automatic update waits for you.` A workflow change and a breaking change are named the same way. The lists themselves stay on the manifest.

## When an automatic update is allowed

`allowsAutoUpdate(manifest)` is true only when the reader returned that manifest, `manual_steps` is empty, `workflow_changes` is empty, and `breaking` is false. A copy of the fields, or any other object, is false.

An automatic patch update must call it and wait for a person when it is false, even when an auto-update setting is on. `policy.auto_update` in [factory.json](configuration.md) is still ignored; it does not grant an update.

## A factory that is too old

`refuseUpgradeFrom(manifest, currentVersion)` compares package versions as numbers, not as text.

- It returns null when `currentVersion` is `upgrades_from` or newer. A factory newer than `version` is not refused here.
- It returns `This factory is 0.9.0, which is older than 0.10.0, the oldest version this release upgrades. Update to 0.10.0 or newer first.` when the factory is older. The numbers are the real ones.
- It returns `This factory's version cannot be read, so the update is refused.` when `currentVersion` is not a release number. A tag prefix, a blank, or a pre-release is not read.
- It throws when `manifest` is not a value the reader returned.

The same refusal applies to a person's Update and to an automatic one. This release cannot migrate that factory.

## Who calls this

The release pipeline writes `upgrade.json` with `bin/release upgrade` ([releases](releases.md#upgradejson-of-a-release)) and checks it with `readUpgradeManifest` before anything is published, so a file the factory would refuse fails the release instead.

The automatic update comes after this module, and so do the banner and the npm update check below; they call it. Their workflows are not edited here.

- The automatic patch update ([below](#automatic-patch-updates)) reads the manifest with `attested: true` only after its provenance check has passed. It refuses when `refuseUpgradeFrom` returns a sentence, and when `allowsAutoUpdate` is false.
- The update banner shows the release, its changelog and the reason Update is off, and refuses a factory older than `upgrades_from` with the sentence from `refuseUpgradeFrom` ([The release check](#the-release-check)). A release that needs a person still offers Update to that person; only the automatic path waits. Update writes the request in [Rollback](#rollback) and restarts; it does not check out the tag itself.
- The npm update check calls `refuseUpgradeFrom` when it was given a manifest this reader returned, and only for a release version, which is what that function reads. It never moves a git checkout. `allowsAutoUpdate` false does not hide the npm command, because this path runs nothing.

## The release check

Once a day, and at start, the factory GETs `https://api.github.com/repos/jaiphlang/factory/releases/latest` with two headers: `Accept: application/vnd.github+json` and `User-Agent: jaiph-factory/<version>`. Nothing else is sent: no id, path, repository name or token. `update_check: false` sends no request, and the demo makes none. A failure is one log line and no banner.

A newer release shows a banner on every page, after any error and never folded under "more notices", with its changelog behind **What's new**. The check, the install kind and the reason Update is off are read once, when the check runs, at start, and when the checkout moves (one `git rev-parse` every 30 s; the install is read again only when it changed). `/api/status` serves them from memory and runs no git. The code is in [server/workspace/release-check.mjs](../server/workspace/release-check.mjs).

**Trust.** Nothing about a release is trusted because it came over HTTPS. Every update path makes one check, `fetchSignedRelease` in [server/workspace/signed-release.mjs](../server/workspace/signed-release.mjs): the release's `release.json` must carry a signature by a key pinned in `release/keys.json` of the running factory, with both Ed25519 and ML-DSA-65 ([signing](releases.md#signing-a-release)). The upgrade fields, the commit, the npm tarball's sha512 and the worker image's digest all come from that one file. It needs Node 24 or newer and no other tool. Unsigned yet, offline, a signature that does not verify, a missing or unreadable file, or a version that is not the release's: the banner and changelog stay and Update is off, with the reason. A factory older than `upgrades_from` is refused with `refuseUpgradeFrom`.

**When Update is offered.** Only under the launcher of `jaiph-factory start`, which installs the update and goes back when it is not healthy. A factory that your own supervisor runs with `FACTORY_SUPERVISED=1` has no such launcher, so it gets the notice and the reason only. The install must be one of:

- a clean release install: detached at exactly one `vX.Y.Z`, no changes to tracked files;
- a global npm install whose folder the factory's user can write ([An npm install](#an-npm-install)).

A development checkout, a dirty one, or another npm install gets the notice and the reason only.

**What Update does.**

1. It waits until no run is in flight. New work does not start meanwhile, and no run is stopped. **Cancel update** ends the wait and work resumes.
2. After 30 minutes it gives up: new work resumes, the banner stays and says the update waits until no run is in flight, and Update is offered again.
3. Under Docker isolation it pulls the worker image the signed manifest names, by digest. When that fails it pulls nothing; the launcher then builds the image itself.
4. On an npm install it downloads the package from the npm registry into `state/updates/` and keeps it only when its sha512 is the one the signed manifest names. Other bytes stop the update with the reason.
5. It writes `pending-update.json` and exits with status 75 so the launcher checks out the tag, or installs the verified package, and rolls back if the new version is not healthy ([Rollback](#rollback)).

Shipped workflows are never overwritten: they keep the notice on the Flows page.

## Automatic patch updates

Off unless `auto_update` in [factory.json](configuration.md) is exactly `"patch"`. Each tick, on an install where Update is offered, a newer patch of the same major.minor is verified, then applied when no run is in flight; a busy factory waits and holds nothing back. A minor or major release is never applied, and neither is a development checkout. On an npm install the proof is the package's sha512 in the signed manifest, checked as in step 4 above. `update_check: false` sends no request, so nothing is found to apply.

**Provenance, before anything of the new tree is read.** The release's manifest must be signed by a pinned key, and the tag must peel to the commit it names (`verifyProvenance` in `server/workspace/provenance.mjs`). No network, an unsigned release, or another commit fail closed. A refusal is one sentence in Activity and on Settings, such as `Release v0.1.1 cannot be verified: it is not signed yet. This version stays in place.`; it is tried again after an hour.

**Then** the manifest is read with `attested: true`; the update is refused when `refuseUpgradeFrom` gives a sentence or `allowsAutoUpdate` is false. The tag is peeled again just before the restart. The factory then writes `pending-update.json` with the tag and the verified commit and exits 75; the launcher moves to that commit ([Rollback](#rollback)). The running process never checks out or runs the new tag.

What is sent: the release check above, one fetch of the tag from `origin` when it is not in the checkout, and plain GETs of the release's `release.json` and `release.json.sig` (and, on an npm install, of the package). No id, path or token of yours.

## An npm install

`detectInstall` in [server/workspace/npm-update.mjs](../server/workspace/npm-update.mjs) reads the install from the directory. A work tree is `git` when the install is its top directory: a release install, a development checkout, or a checkout linked under `node_modules`. It is also `git` when the install lies elsewhere in that work tree, except an npm package of this factory. The package's directory, `node_modules/@jaiph/factory`, is `npm` when that directory is not the work tree top. An unrelated repository does not hide that package, including when the path is gitignored. Anything else stays other. The kind is not inferred from a name alone.

When `update_check` is not `false`, the check GETs the npm registry. [Configuration](configuration.md) lists the URL and the two headers, and nothing else is sent. `update_check: false` sends no request. A failure sets `note` on the result for the caller to log, and does not change the install.

A global npm install updates itself with Update, as a release install does, when the factory's user can write where npm installed it: the package folder's parent (`<prefix>/lib/node_modules/@jaiph`) and `<prefix>/bin`. Install it as that user into a prefix it owns, such as `npm install -g --prefix ~/.local @jaiph/factory` ([server setup](server-setup.md#step-1-prepare-the-server)). An install under `/usr` that only root can write cannot do this; Settings says so.

Any other npm install whose registry version is newer is told `npm install -g @jaiph/factory@<version>`. A stable install is told `dist-tags.latest`. A prerelease install is also told `dist-tags.next` when that is newer. The factory does not run the command. A git checkout is told nothing and is not checked out by this path. Release installs move only through [Rollback](#rollback).

When the caller has an attested manifest, a release version older than `upgrades_from` is refused with `refuseUpgradeFrom` and is not given the command. A prerelease is not a release number, so that function is not asked. This check depends on the manifest module above (I-0274) and does not change it.

## Rollback

A release install is a checkout of this factory whose HEAD is detached at exactly one tag `vX.Y.Z`. The number is a release version, the same shape as `version` above, with `v` in front. `git checkout vX.Y.Z` leaves that checkout, and so does an install that followed the release instructions and ended on the tag. `releaseTag` in [server/workspace/update.mjs](../server/workspace/update.mjs) is that test. A branch, including `main` and a branch whose commit is also tagged, is a development checkout. So is a detached commit with no release tag, or with more than one. Development checkouts are never moved.

An update writes `pending-update.json` in the state directory, then restarts (exit status 75):

```json
{ "tag": "v0.2.0" }
```

The file has that key, and an automatic update adds `commit`, the full id of the commit its provenance check proved: `{ "tag": "v0.2.1", "commit": "<40 hex>" }`. The tag is `v` and a release version. The launcher (`bin/factory`) reads it before it starts the factory. On a development checkout it deletes the request, prints one sentence, and starts the checkout it is already on. With a `commit` it first confirms the tag still points at it, checks out that commit (not the tag name), and confirms HEAD is that commit; otherwise it goes back to the previous tag and prints one sentence.

On a release install it records the current tag and copies the ledger (including `state.json`), `version.json` and the clone's `factory.json` into `state/backups/<schema>-<schema>-<time>/`. The schema in the directory name is the one `version.json` holds, because the next schema is not known yet. It writes `update.json` with the previous tag, the new tag and that path, then checks out the new tag and starts it. While `update.json` names the copy, a migration keeps it even past the newest five snapshots.

Healthy means `GET /healthz` returns 200. The launcher waits [`FACTORY_UPDATE_DEADLINE`](configuration.md) seconds from the moment the new process starts. The default is 120. A process that exits first is not healthy.

If it is healthy, the new tag stays and `update.json` is removed. The backup stays with the other snapshots.

If it is not, the launcher stops that process, checks out the previous tag, restores the backup, and only then starts the previous version. The restore puts the ledger, `version.json` and `factory.json` back, so the previous version never reads migrated data. Activity then shows `factory rolled back to v0.1.0 and restored the backup`.

Before the launcher acts on `pending-update.json`, it checks the request again against the signed release, with the keys of the version that is running (`checkPendingUpdate` in [server/workspace/update.mjs](../server/workspace/update.mjs)). The file lies in the state directory, which an agent in host isolation can write, so it is trusted for nothing: a checkout request must name the commit the signed manifest names, and a package request the sha512 it names. Anything else, offline included, is dropped with one sentence, and nothing moves.

An npm install is moved the same way, with the package in place of the checkout. The launcher copies the file from `state/updates/` into a private directory, checks that the copy has the sha512 that was verified, takes the same backup, renames the running package to `.factory-previous` beside it, and runs `npm install --global --prefix <prefix> --ignore-scripts` on the copy. If that fails, or installs another version, the running package is put back and nothing else changes. A healthy new version deletes `.factory-previous`. One that is not healthy is removed, `.factory-previous` is renamed back, and the backup is restored, as above.

If the rollback fails, the launcher stops. It prints one sentence naming the tag, the reason and the backup path, and it does not change the backup. A supervisor that only restarts on status 75 does not do this. `jaiph-factory start` is the launcher that does.

## Migrations

Start runs the numbered migrations in [server/migrations/](../server/migrations/) before it reads factory.json and before the workers start, from the recorded schema to this factory's. Each names what it touches and has an idempotent `up`. A second start does not run them again. The snapshot taken first includes the clone's `factory.json`. A migration that fails restores that snapshot, and start refuses with one sentence naming the migration, the error and the backup. See [the ledger](ledger.md#schema-version).

**factory.json keys.** A release that renames or removes a key rewrites `.jaiph/factory/factory.json` and commits that file, the way a Settings save does, with one Activity note. `pull_env` becomes `ship_env`. `policy.build_floor_percent` and `policy.max_drift_minutes` are removed. A later migration renames `policy.auto_merge` to `policy.auto_land`, `policy.auto_merge_max_lines` to `policy.auto_land_max_lines` and `policy.merge_batch` to `policy.check_batch`, in its own commit. Migration 0009 rewrites `policy.risk_threshold` T as `policy.min_safety` 11 − T (safety replaced risk on the reverse scale), in its own commit too. When only the old name is in the file, it is still read and the start log says so once; when both are set, the new name is used. A later release stops reading the old names. Every other key stays, including an edit that is only in the working copy of that file. The commit contains that file alone, so other uncommitted files stay uncommitted. The commit is made before start reads the file, so `ship_env` applies on that same start. An unfinished merge, a conflict on the file, or a `pull_env` value that is not a list of environment variable names refuses to start, and the snapshot is restored. A file that already has the new keys is left as it is, with no second commit and no second note.

**Workflows.** A migration never edits the repository's workflows. When `shipped.json` records a copy and the shipped file has changed, and the copy is not already those bytes, the migration opens a workflow-upgrade issue. Each file is a three-way merge: previous shipped as base, your copy as ours, this release as theirs. The issue shows the upstream change (previous shipped → this release) and, when the merge is clean, the exact merged file for rewire to write, or a patch from the current copy to that file when the whole file would not fit in the instruction. A conflict, including several conflicting regions in one file, a base that cannot be recovered, or a merge that cannot be run, shows both sides and is not guessed. The previous shipped bytes come from the copy when it still matches the recorded hash, else from the install left aside beside the package, else from the previous release tag, each checked against `shipped.json`. The files stay as they are. When the body would hit the 20,000-character rewire instruction, one issue per path is filed (fingerprint per version and path). A file that still would not fit is split into further issues, with no cap on how many, so nothing is truncated. The text to write is fenced with more backticks than the file itself contains, so a fence inside a skill file does not end the block. If the upgrade cannot be built, the issue says why, and start continues. That does not restore the snapshot. A failed rewrite of factory.json keys still refuses to start. The issue is filed once for that factory version; a second start, or a second run for the same version, does not open another. A later release that changes the shipped workflows adds its own numbered migration that runs the same check. With no `shipped.json`, there is nothing to compare, so no issue is opened.

**Contract changes** follow the two-step rule: a new def is optional in one release, and the def it replaces is removed only in a later one, never both in the same release. The factory that lands the first step still checks workflows against the contract that requires the old name. How the def stays exported is in [the convention](workflows.md#the-convention-a-workflow-set-must-keep).
