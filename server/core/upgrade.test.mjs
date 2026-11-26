import assert from "node:assert/strict";
import { test } from "node:test";

import {
  UPGRADE_LIMITS, UpgradeError, allowsAutoUpdate, readUpgradeManifest, refuseUpgradeFrom, upgradeSummary,
} from "./upgrade.mjs";

const clean = {
  version: "0.2.1",
  upgrades_from: "0.2.0",
  migrations: [],
  manual_steps: [],
  workflow_changes: [],
  breaking: false,
};

const textOf = (overrides = {}, drop = []) => {
  const body = { ...clean, ...overrides };
  for (const key of drop) delete body[key];
  return JSON.stringify(body);
};

const read = (text) => readUpgradeManifest(text, { attested: true });

const refuses = (text, pattern) => assert.throws(() => read(text), pattern);

test("the documented manifest is accepted and allows an automatic update", () => {
  const documented = `{
  "version": "0.2.1",
  "upgrades_from": "0.2.0",
  "migrations": ["0001-ledger"],
  "manual_steps": [],
  "workflow_changes": [],
  "breaking": false
}`;
  const manifest = read(documented);
  assert.equal(manifest.version, "0.2.1");
  assert.equal(manifest.upgrades_from, "0.2.0");
  assert.deepEqual(manifest.migrations, ["0001-ledger"]);
  assert.deepEqual(manifest.manual_steps, []);
  assert.deepEqual(manifest.workflow_changes, []);
  assert.equal(manifest.breaking, false);
  assert.equal(allowsAutoUpdate(manifest), true);
  assert.equal(upgradeSummary(manifest), "0.2.1 upgrades from 0.2.0. An automatic update is allowed.");
  assert.equal(refuseUpgradeFrom(manifest, "0.2.0"), null);
  assert.throws(() => { manifest.manual_steps.push("Later."); }, TypeError);
  assert.throws(() => { manifest.breaking = true; }, TypeError);
});

test("a clean patch manifest allows an automatic update, including one that only migrates", () => {
  assert.equal(allowsAutoUpdate(read(textOf())), true);
  assert.equal(allowsAutoUpdate(read(textOf({ migrations: ["0001-ledger", "0002-factory-json"] }))), true);
  const trimmed = read(textOf({ manual_steps: ["  Restart once.  "], workflow_changes: [] }));
  assert.deepEqual(trimmed.manual_steps, ["Restart once."]);
  assert.equal(allowsAutoUpdate(trimmed), false);
  const step = "a".repeat(UPGRADE_LIMITS.text);
  assert.equal(read(textOf({ manual_steps: [step] })).manual_steps[0], step);
  const id = `0001-${"a".repeat(UPGRADE_LIMITS.id - 5)}`;
  assert.equal(id.length, UPGRADE_LIMITS.id);
  assert.deepEqual(read(textOf({ migrations: [id] })).migrations, [id]);
});

test("an automatic update is refused when manual steps are listed", () => {
  const manifest = read(textOf({ manual_steps: ["Restart the supervisor."] }));
  assert.equal(allowsAutoUpdate(manifest), false);
  assert.equal(upgradeSummary(manifest), "0.2.1 upgrades from 0.2.0. It needs a manual step, so an automatic update waits for you.");
});

test("an automatic update is refused when workflow changes are listed", () => {
  const manifest = read(textOf({ workflow_changes: ["flows/factory.jh gains a def."] }));
  assert.equal(allowsAutoUpdate(manifest), false);
  assert.equal(upgradeSummary(manifest), "0.2.1 upgrades from 0.2.0. It needs a workflow change, so an automatic update waits for you.");
});

test("an automatic update is refused when breaking is set", () => {
  const manifest = read(textOf({ breaking: true }));
  assert.equal(allowsAutoUpdate(manifest), false);
  assert.equal(upgradeSummary(manifest), "0.2.1 upgrades from 0.2.0. It is a breaking change, so an automatic update waits for you.");
});

test("several reasons to wait are all named", () => {
  const manifest = read(textOf({
    manual_steps: ["One.", "Two."],
    workflow_changes: ["A change."],
    breaking: true,
  }));
  assert.equal(allowsAutoUpdate(manifest), false);
  assert.equal(
    upgradeSummary(manifest),
    "0.2.1 upgrades from 0.2.0. It needs 2 manual steps and a workflow change and is a breaking change, so an automatic update waits for you.",
  );
});

test("a manifest the reader did not return never allows an update", () => {
  const manifest = read(textOf());
  assert.equal(allowsAutoUpdate(manifest), true);
  assert.equal(allowsAutoUpdate(null), false);
  assert.equal(allowsAutoUpdate({}), false);
  assert.equal(allowsAutoUpdate({ ...manifest, breaking: false, manual_steps: [], workflow_changes: [] }), false);
  assert.throws(() => upgradeSummary({ ...manifest }), /This release manifest cannot be used/);
  assert.throws(() => refuseUpgradeFrom({ ...manifest }, "0.2.1"), /This release manifest cannot be used/);
});

test("a missing, unattested or non-text manifest is refused", () => {
  for (const text of [null, undefined, "", " \n\t"]) {
    assert.throws(() => readUpgradeManifest(text, { attested: true }), (err) => {
      assert.ok(err instanceof UpgradeError);
      assert.equal(err.message, "This release has no upgrade.json, so the update is refused.");
      return true;
    });
  }
  for (const options of [undefined, null, {}, { attested: false }, { attested: "true" }]) {
    assert.throws(() => readUpgradeManifest(textOf(), options), /not attested, so the update is refused/);
  }
  assert.throws(() => readUpgradeManifest("{", { attested: false }), /not attested/);
  assert.throws(() => readUpgradeManifest(clean, { attested: true }), /upgrade.json must be text/);
});

test("a malformed manifest is refused", () => {
  refuses("{", /not JSON/);
  refuses("null", /must be an object/);
  refuses("[]", /must be an object/);
  refuses("1", /must be an object/);
  refuses("x".repeat(UPGRADE_LIMITS.bytes), /not JSON/);
  refuses("x".repeat(UPGRADE_LIMITS.bytes + 1), /larger than 64 KB/);
  refuses(textOf().replace('"breaking":false', '"breaking":false,"extra":1'), /unknown key: extra/);
  refuses(`{"__proto__":{"admin":true},${textOf().slice(1)}`, /unknown key: __proto__/);
  refuses(textOf().replace('"version"', '"ver\\u0073ion"'), /keys cannot use escapes/);
  refuses(textOf({ breaking: true }).replace('"breaking":true', '"breaking":true,"breaking":false'), /repeats the key breaking/);
  refuses(textOf({}, ["migrations", "breaking"]), /missing migrations, breaking/);
  for (const version of ["v0.2.1", "0.2", "0.2.1-rc.1", "01.2.0", "0.2.01", "0.2.1 ", "1000000.0.0"]) {
    refuses(textOf({ version }), /version must be a release number/);
  }
  refuses(textOf({ version: "0.2.0", upgrades_from: "0.2.1" }), /upgrades_from is newer than its version/);
  refuses(textOf({ breaking: "false" }), /breaking must be true or false/);
  refuses(textOf({ migrations: "0001-ledger" }), /migrations must be a list/);
  for (const id of ["1-ledger", "0001-", "0001-Ledger", "0001-ledger.json", `0001-${"a".repeat(60)}`]) {
    refuses(textOf({ migrations: [id] }), /migration 1 must look like 0001-ledger/);
  }
  refuses(textOf({ migrations: ["0002-settings", "0001-ledger"] }), /lists 0001-ledger after 0002-settings/);
  refuses(textOf({ migrations: ["0001-a", "0001-b"] }), /lists 0001-b after 0001-a/);
  refuses(textOf({ migrations: Array.from({ length: UPGRADE_LIMITS.migrations + 1 }, (_, i) => `${String(i + 1).padStart(4, "0")}-step`) }), /more than 50 migrations/);
  refuses(textOf({ manual_steps: "Restart." }), /manual steps must be a list/);
  refuses(textOf({ manual_steps: [1] }), /manual step 1 must be text/);
  refuses(textOf({ manual_steps: ["  "] }), /manual step 1 is empty/);
  refuses(textOf({ manual_steps: ["See <b>this</b>."] }), /looks like markup/);
  refuses(textOf({ manual_steps: ["one\ntwo"] }), /must be one line/);
  refuses(textOf({ manual_steps: ["a".repeat(UPGRADE_LIMITS.text + 1)] }), /longer than 200 characters/);
  refuses(textOf({ manual_steps: ["Restart.", "  Restart."] }), /repeats a manual step/);
  refuses(textOf({ manual_steps: Array.from({ length: UPGRADE_LIMITS.steps + 1 }, (_, i) => `Step ${i}.`) }), /more than 20 manual steps/);
  refuses(textOf({ workflow_changes: ["  "] }), /workflow change 1 is empty/);
  const quoted = read(textOf({ manual_steps: ['Use the "version" key, then { "breaking": true }.'] }));
  assert.equal(quoted.manual_steps.length, 1);
  assert.equal(allowsAutoUpdate(quoted), false);
});

test("a factory older than upgrades_from is refused, and one at that version is not", () => {
  const manifest = read(textOf({ version: "0.10.1", upgrades_from: "0.10.0" }));
  assert.equal(
    refuseUpgradeFrom(manifest, "0.9.0"),
    "This factory is 0.9.0, which is older than 0.10.0, the oldest version this release upgrades. Update to 0.10.0 or newer first.",
  );
  assert.equal(refuseUpgradeFrom(manifest, "0.10.0"), null);
  assert.equal(refuseUpgradeFrom(manifest, "0.10.1"), null);
  assert.equal(refuseUpgradeFrom(manifest, "0.11.0"), null);
  const same = read(textOf({ version: "0.2.1", upgrades_from: "0.2.1" }));
  assert.equal(refuseUpgradeFrom(same, "0.2.1"), null);
  assert.match(refuseUpgradeFrom(same, "0.2.0"), /older than 0.2.1/);
  for (const version of ["v0.10.0", "", "0.10", "0.10.0\n", null, undefined]) {
    assert.equal(refuseUpgradeFrom(manifest, version), "This factory's version cannot be read, so the update is refused.");
  }
});
