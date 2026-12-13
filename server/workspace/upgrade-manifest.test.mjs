// The release writes upgrade.json from the tree: the migrations and shipped
// files since the previous release, and the manual steps and breaking note
// from the version's CHANGELOG section. The factory's own reader accepts it.

import assert from "node:assert/strict";
import { test } from "node:test";

import { readUpgradeManifest } from "../core/upgrade.mjs";
import { UPGRADES_FROM, buildUpgradeManifest, changelogUpgrade, migrationIds, previousReleaseTag, workflowChanges } from "./upgrade-manifest.mjs";

const CHANGELOG = `# Changelog

## [Unreleased]

## [0.1.2] - 2026-12-14

### Changed

- Something.

### Manual steps

- Drop FACTORY_SUPERVISED=1 from the systemd unit,
  then restart it.
- Reinstall under ~/.local.

## [0.1.1] - 2026-12-13

### Breaking

- Old thing.
`;

test("the previous release is the newest release tag below this version", () => {
  assert.equal(previousReleaseTag(["v0.1.0", "v0.1.1", "v0.2.0", "v0.1.10-rc.1", "nightly"], "0.1.2"), "v0.1.1");
  assert.equal(previousReleaseTag(["v0.1.9", "v0.1.10"], "0.2.0"), "v0.1.10");
  assert.equal(previousReleaseTag([], "0.1.0"), null);
});

test("manual steps and breaking come from the version's own section", () => {
  assert.deepEqual(changelogUpgrade(CHANGELOG, "0.1.2"), {
    manual_steps: ["Drop FACTORY_SUPERVISED=1 from the systemd unit, then restart it.", "Reinstall under ~/.local."],
    breaking: false,
  });
  assert.deepEqual(changelogUpgrade(CHANGELOG, "0.1.1"), { manual_steps: [], breaking: true });
});

test("shipped files changed since the previous release are listed, at most the reader's limit", () => {
  assert.deepEqual(workflowChanges("M\tflows/triage.jh\nA\tscorers/safety/scorer.md\nD\tskills/x.md\nM\tserver/main.mjs"), [
    "flows/triage.jh changed", "scorers/safety/scorer.md added", "skills/x.md removed",
  ]);
  const many = workflowChanges(Array.from({ length: 25 }, (_, i) => `M\tflows/f${i}.jh`).join("\n"));
  assert.equal(many.length, 20);
  assert.equal(many.at(-1), "and 6 more shipped files changed");
});

test("the manifest lists only new migrations and passes the factory's reader", () => {
  assert.deepEqual(migrationIds(["server/migrations/0009-safety.mjs", "server/migrations/0009-safety.test.mjs", "server/migrations/index.mjs", "server/migrations/0001-proposed.mjs"]), ["0001-proposed", "0009-safety"]);
  const text = buildUpgradeManifest({
    version: "0.1.2",
    changelog: CHANGELOG,
    migrationsNow: ["0009-safety", "0010-next"],
    migrationsBefore: ["0009-safety"],
    nameStatus: "M\tflows/triage.jh",
  });
  const manifest = readUpgradeManifest(text, { attested: true });
  assert.equal(manifest.upgrades_from, UPGRADES_FROM);
  assert.deepEqual([...manifest.migrations], ["0010-next"]);
  assert.deepEqual([...manifest.workflow_changes], ["flows/triage.jh changed"]);
  assert.equal(manifest.manual_steps.length, 2);
  assert.equal(manifest.breaking, false);
});

test("a manual step the reader would refuse fails the release, not the update", () => {
  const changelog = CHANGELOG.replace("Reinstall under ~/.local.", "Run <b>this</b>.");
  assert.throws(() => buildUpgradeManifest({ version: "0.1.2", changelog, migrationsNow: [], migrationsBefore: [], nameStatus: "" }), /upgrade|manual/i);
});
