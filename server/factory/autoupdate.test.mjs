// The opt-in automatic patch update with a stand-in release and a real git
// repository: it applies only a newer patch with provenance, only when no
// run is in flight, and writes the verified commit for the launcher.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { releaseKit } from "../../test/signed-release-kit.mjs";
import { readUpgradeManifest } from "../core/upgrade.mjs";
import { RETRY_MS, driveAutoUpdate } from "./auto-update.mjs";
import { updateStatus } from "./release-update.mjs";

const dirs = [];
const tmp = (prefix) => {
  const made = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(made);
  return made;
};
after(() => dirs.forEach((made) => rmSync(made, { recursive: true, force: true })));

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim();
const manifestOf = (fields = {}) => readUpgradeManifest(JSON.stringify({ version: "0.1.1", upgrades_from: "0.1.0", migrations: [], manual_steps: [], workflow_changes: [], breaking: false, ...fields }), { attested: true });
const tagOf = (version) => ({ version, tag: `v${version}`, url: "", notes: "" });

// `release` is the signed release GitHub serves: "ok" (signed, naming the
// tag's commit), "unsigned", or "wrong" (signed, naming another commit).
function setup({ version = "0.1.1", autoUpdate = true, active = [], blocker = null, manifest = manifestOf(), release = "ok", offline = false, kind = "release" } = {}) {
  const home = tmp("autoupdate-home-");
  const stateDir = tmp("autoupdate-state-");
  git(home, "init", "-q");
  writeFileSync(join(home, "a.txt"), "one\n");
  git(home, "add", "a.txt");
  git(home, "commit", "-q", "-m", "one");
  for (const tag of ["v0.1.1", "v0.2.0", "v1.0.0"]) git(home, "tag", tag);
  const built = git(home, "rev-parse", "HEAD");
  const kit = releaseKit({ version: "0.1.1", commit: release === "wrong" ? "e".repeat(40) : built, signed: release !== "unsigned" });
  const runs = kit.asked;
  const log = [];
  const state = { now: 1_000_000 };
  const factory = {
    config: { home, stateDir, version: "0.1.0", autoUpdate, isolation: "host" },
    store: { state: { active }, logDispatch: (entry) => log.push(entry.note) },
    clock: { wall: () => state.now },
    log: () => {},
    releaseOptions: {
      keys: kit.keys,
      fetch: async (url) => {
        if (offline) throw new Error("offline");
        return kit.fetch(url);
      },
    },
    releaseWatch: { release: tagOf(version), kind, supervised: true, installable: () => kind === "release" || kind === "npm", refreshInstall() {}, blocker: () => blocker, snapshot: () => ({ ...tagOf(version), blocker }), verified: { version, manifest } },
    restarts: 0,
    requestRestart() { this.restarts += 1; },
    prepareRestart: async () => {},
  };
  const drive = async () => {
    await driveAutoUpdate(factory, state.now);
    await factory.autoUpdate?.verifying;
    return driveAutoUpdate(factory, state.now);
  };
  return { factory, drive, log, state, stateDir, home, built, runs, kit };
}

const pending = (stateDir) => join(stateDir, "pending-update.json");

test("a patch with provenance applies when idle: the verified commit is written and the factory restarts", async () => {
  const { factory, drive, log, stateDir, built } = setup();
  assert.equal(await drive(), true);
  assert.deepEqual(JSON.parse(readFileSync(pending(stateDir), "utf8")), { tag: "v0.1.1", commit: built });
  assert.equal(factory.restarts, 1);
  assert.match(log.at(-1), /updating to 0\.1\.1 automatically \(signed release\)/);
  assert.equal(await driveAutoUpdate(factory, 2_000_000), false, "the update wait holds nothing back here and does not restart twice");
  assert.equal(factory.restarts, 1);
});

test("a busy factory waits, and applies once no run is in flight", async () => {
  const { factory, drive, stateDir } = setup({ active: [{ run_id: "r1" }] });
  assert.equal(await drive(), false);
  assert.equal(existsSync(pending(stateDir)), false);
  assert.equal(factory.restarts, 0);
  factory.store.state.active = [];
  await drive();
  assert.equal(factory.restarts, 1);
  assert.equal(existsSync(pending(stateDir)), true);
});

test("a minor or a major release never applies by itself", async () => {
  for (const version of ["0.2.0", "1.0.0"]) {
    const { factory, drive, runs, stateDir } = setup({ version });
    assert.equal(await drive(), false);
    assert.equal(runs.length, 0, "nothing is even verified");
    assert.equal(existsSync(pending(stateDir)), false);
    assert.equal(factory.restarts, 0);
  }
});

test("it is off unless auto_update is on, and a development checkout is never moved", async () => {
  for (const options of [{ autoUpdate: false }, { kind: "development" }, { kind: "dirty" }]) {
    const { factory, drive, runs } = setup(options);
    assert.equal(await drive(), false);
    assert.equal(runs.length, 0);
    assert.equal(factory.restarts, 0);
  }
});

test("an npm install updates to the package the signed release names", async () => {
  const { factory, drive, stateDir, kit } = setup({ kind: "npm" });
  await drive();
  assert.equal(factory.autoUpdate?.refused, undefined);
  const request = JSON.parse(readFileSync(pending(stateDir), "utf8"));
  assert.equal(request.tag, "v0.1.1");
  assert.equal(request.sha512, JSON.parse(kit.manifest).npm.sha512);
  assert.equal(readFileSync(request.package, "utf8"), "the package");
  assert.equal(factory.restarts, 1);
});

test("an unsigned release is refused with the reason, in Activity and in the status", async () => {
  const { factory, drive, log, stateDir } = setup({ release: "unsigned" });
  assert.equal(await drive(), false);
  const reason = "Release v0.1.1 cannot be verified: it is not signed yet. This version stays in place.";
  assert.deepEqual(log, [`automatic update refused: ${reason}`]);
  assert.equal(updateStatus(factory).auto_refused, reason);
  assert.equal(existsSync(pending(stateDir)), false);
  assert.equal(factory.restarts, 0);
});

test("a signed release of another commit, and no network, are refused", async () => {
  for (const options of [{ release: "wrong" }, { offline: true }]) {
    const { factory, drive, stateDir } = setup(options);
    assert.equal(await drive(), false);
    assert.match(factory.autoUpdate.refused, /version stays in place\.$/i);
    assert.equal(existsSync(pending(stateDir)), false);
  }
});

test("an update the release check turned off, or one that needs a person, is refused after provenance", async () => {
  const unattested = setup({ blocker: "Release v0.1.1 cannot be verified: its signature does not verify." });
  assert.equal(await unattested.drive(), false);
  assert.equal(unattested.factory.autoUpdate.refused, "Release v0.1.1 cannot be verified: its signature does not verify.");
  const manual = setup({ manifest: manifestOf({ manual_steps: ["Run the thing."] }) });
  assert.equal(await manual.drive(), false);
  assert.match(manual.factory.autoUpdate.refused, /needs you/);
  assert.equal(existsSync(pending(manual.stateDir)), false);
});

test("a tag moved after it was verified is refused", async () => {
  const { factory, drive, home, stateDir } = setup({ active: [{ run_id: "r1" }] });
  await drive();
  assert.ok(factory.autoUpdate.proven, "verified while busy");
  writeFileSync(join(home, "a.txt"), "two\n");
  git(home, "commit", "-q", "-am", "two");
  git(home, "tag", "-f", "v0.1.1");
  factory.store.state.active = [];
  assert.equal(await drive(), false);
  assert.match(factory.autoUpdate.refused, /changed after it was verified/);
  assert.equal(existsSync(pending(stateDir)), false);
});

test("a refusal is tried again after an hour, and Activity says each reason once", async () => {
  const { factory, drive, log, state, built } = setup({ release: "unsigned" });
  await drive();
  await drive();
  assert.equal(log.length, 1);
  state.now += RETRY_MS + 1;
  const signed = releaseKit({ version: "0.1.1", commit: built });
  Object.assign(factory.releaseOptions, { keys: signed.keys, fetch: signed.fetch });
  assert.equal(await drive(), true);
  assert.equal(factory.restarts, 1);
});
