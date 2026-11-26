# Updating the factory

**Summary.** A release carries `upgrade.json`: its version, the oldest version it upgrades, the migrations it runs, any manual steps, any workflow changes, and whether the change is breaking. This page is the owner of that file and of rollback. The reader accepts it only when every field matches, and an automatic update is allowed only when the release needs nothing from a person. A release install that is not healthy in time returns to the previous tag and its backup; a development checkout is never moved.

The module is `server/core/upgrade.mjs`. It reads the file's text. It does not open a path, so a tag that is not yet trusted is never read as code. The release pipeline writes the file. Provenance (a signed tag or a release attestation) is checked by the caller before it passes `attested: true`. This module does not check a signature.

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

The shipped-workflows notice is computed when the Flows page is read and is not a migration: it changes no data.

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

The release pipeline (I-0202) writes `upgrade.json`. It does not call these functions, and this module does not change that pipeline.

Two issues depend on this module and come after it. Their workflows are not edited here.

- The automatic patch update (I-0200) must call `readUpgradeManifest(text, { attested: true })` only after its provenance check has passed. It refuses when `refuseUpgradeFrom` returns a sentence. It must call `allowsAutoUpdate` and not apply the release when that is false.
- The update banner (I-0199) must show `upgradeSummary` before Update, and refuse a factory older than `upgrades_from` with the sentence from `refuseUpgradeFrom`. A release that needs a person still offers Update to that person; only the automatic path waits. Update writes the request in [Rollback](#rollback) and restarts; it does not check out the tag itself.

## Rollback

A release install is a checkout of this factory whose HEAD is detached at exactly one tag `vX.Y.Z`. The number is a release version, the same shape as `version` above, with `v` in front. `git checkout vX.Y.Z` leaves that checkout, and so does an install that followed the release instructions and ended on the tag. `releaseTag` in [server/workspace/update.mjs](../server/workspace/update.mjs) is that test. A branch, including `main` and a branch whose commit is also tagged, is a development checkout. So is a detached commit with no release tag, or with more than one. Development checkouts are never moved.

An update writes `pending-update.json` in the state directory, then restarts (exit status 75):

```json
{ "tag": "v0.2.0" }
```

The file has that one key. The tag is `v` and a release version. The launcher (`bin/factory`) reads it before it starts the factory. On a development checkout it deletes the request, prints one sentence, and starts the checkout it is already on.

On a release install it records the current tag and copies the ledger (including `state.json`), `version.json` and the clone's `factory.json` into `state/backups/<schema>-<schema>-<time>/`. The schema in the directory name is the one `version.json` holds, because the next schema is not known yet. It writes `update.json` with the previous tag, the new tag and that path, then checks out the new tag and starts it. While `update.json` names the copy, a migration keeps it even past the newest five snapshots.

Healthy means `GET /healthz` returns 200. The launcher waits [`FACTORY_UPDATE_DEADLINE`](configuration.md) seconds from the moment the new process starts. The default is 120. A process that exits first is not healthy.

If it is healthy, the new tag stays and `update.json` is removed. The backup stays with the other snapshots.

If it is not, the launcher stops that process, checks out the previous tag, restores the backup, and only then starts the previous version. The restore puts the ledger, `version.json` and `factory.json` back, so the previous version never reads migrated data. Activity then shows `factory rolled back to v0.1.0 and restored the backup`.

If the rollback fails, the launcher stops. It prints one sentence naming the tag, the reason and the backup path, and it does not change the backup. A supervisor that only restarts on status 75 does not do this. `jaiph-factory start` is the launcher that does.
