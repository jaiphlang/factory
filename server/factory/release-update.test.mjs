// Update from the UI with a stand-in release: it waits until no run is in
// flight and holds new work back meanwhile, gives up after 30 minutes
// without stopping anything, Cancel update resumes work, and the Docker pin
// is pulled when the release has one. Then pending-update.json and a restart.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { releaseKit } from "../../test/signed-release-kit.mjs";
import { ActionError } from "../core/errors.mjs";
import * as update from "./release-update.mjs";

const { UPDATE_WAIT_MS, cancelUpdate, driveUpdate, requestUpdate, updateStatus } = update;
const dirs = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const release = (fields = {}) => ({ version: "0.2.0", tag: "v0.2.0", url: "https://github.com/jaiphlang/factory/releases/tag/v0.2.0", notes: "- New.", current: "0.1.0", install: "release", can_update: true, blocker: null, summary: "", manual_steps: [], ...fields });

function setup({ isolation = "host", active = [], snapshot = release() } = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), "update-state-"));
  dirs.push(stateDir);
  const log = [];
  const state = { now: 1_000_000 };
  const factory = {
    config: { isolation, stateDir },
    store: { state: { active }, logDispatch: (entry) => log.push(entry.note) },
    clock: { wall: () => state.now },
    log: () => {},
    releaseWatch: { snapshot: () => snapshot, refreshInstall() {} },
    restarts: 0,
    requestRestart() { this.restarts += 1; },
    prepareRestart: async () => {},
  };
  return { factory, log, state, stateDir };
}

const pending = (stateDir) => join(stateDir, "pending-update.json");

test("Update is refused with the plain reason when it is off, and when there is no release", async () => {
  const { factory } = setup({ snapshot: release({ can_update: false, blocker: "This install follows a branch, not a release, so update it with git." }) });
  await assert.rejects(async () => requestUpdate(factory), (error) => error instanceof ActionError && /follows a branch/.test(error.message));
  assert.equal(factory.updateWait, undefined);
  const none = setup({ snapshot: null }).factory;
  await assert.rejects(async () => requestUpdate(none), /no newer release/);
  assert.equal(updateStatus(none), null);
});

test("on a checkout, Update moves to the commit of the signed release it verified", async () => {
  const { factory, state, stateDir } = setup();
  factory.releaseWatch.verified = { version: "0.2.0", release: { commit: "f".repeat(40) } };
  requestUpdate(factory);
  assert.equal(await driveUpdate(factory, state.now + 1000), true);
  assert.deepEqual(JSON.parse(readFileSync(pending(stateDir), "utf8")), { tag: "v0.2.0", commit: "f".repeat(40) });
});

test("it waits while a run is in flight, holds new work back, and stops nothing", async () => {
  const { factory, state, stateDir } = setup({ active: [{ run_id: "r1", def: "build" }] });
  requestUpdate(factory);
  assert.equal(updateStatus(factory).waiting.since, new Date(1_000_000).toISOString());
  assert.equal(await driveUpdate(factory, state.now + 60_000), true, "new work is held back");
  assert.equal(factory.store.state.active.length, 1, "the run is untouched");
  assert.equal(factory.restarts, 0);
  assert.equal(existsSync(pending(stateDir)), false);
});

test("idle: pending-update.json names the tag and the factory restarts for the launcher", async () => {
  const { factory, log, state, stateDir } = setup();
  requestUpdate(factory);
  assert.equal(await driveUpdate(factory, state.now + 1000), true);
  assert.deepEqual(JSON.parse(readFileSync(pending(stateDir), "utf8")), { tag: "v0.2.0" });
  assert.equal(factory.restarts, 1);
  assert.deepEqual(readdirSync(stateDir), ["pending-update.json"], "nothing else is written: the shipped workflows stay as they are");
  assert.match(log.at(-1), /updating to 0\.2\.0/);
  assert.equal(await driveUpdate(factory, state.now + 2000), true, "it keeps holding work while it restarts");
  assert.equal(factory.restarts, 1);
});

test("after 30 minutes it gives up, keeps Update available, and says what it waits for", async () => {
  const { factory, state, stateDir } = setup({ active: [{ run_id: "r1" }] });
  requestUpdate(factory);
  assert.equal(await driveUpdate(factory, state.now + UPDATE_WAIT_MS - 1), true);
  assert.equal(await driveUpdate(factory, state.now + UPDATE_WAIT_MS), false, "work is no longer held back");
  assert.equal(factory.store.state.active.length, 1, "no run was stopped");
  const status = updateStatus(factory);
  assert.equal(status.waiting, null);
  assert.equal(status.can_update, true);
  assert.match(status.note, /waits until no run is in flight/);
  assert.equal(existsSync(pending(stateDir)), false);
  state.now += UPDATE_WAIT_MS;
  requestUpdate(factory);
  assert.equal(updateStatus(factory).note, "", "a new request clears the note");
  assert.notEqual(updateStatus(factory).waiting, null);
});

test("Cancel update stops the wait and work resumes", async () => {
  const { factory, log, state } = setup({ active: [{ run_id: "r1" }] });
  requestUpdate(factory);
  cancelUpdate(factory);
  assert.equal(updateStatus(factory).waiting, null);
  assert.equal(await driveUpdate(factory, state.now + 1000), false);
  assert.match(log.at(-1), /update cancelled; work resumes/);
  factory.store.state.active = [];
  assert.equal(await driveUpdate(factory, state.now + 2000), false);
  assert.equal(factory.restarts, 0);
});

test("an install that stopped being updatable while it waited ends the wait with the reason", async () => {
  const state = { snapshot: release() };
  const { factory, state: clock, stateDir } = setup({ active: [{ run_id: "r1" }] });
  factory.releaseWatch.snapshot = () => state.snapshot;
  requestUpdate(factory);
  factory.store.state.active = [];
  state.snapshot = release({ can_update: false, blocker: "This install has local changes, so it is not updated from here. Discard them to update." });
  assert.equal(await driveUpdate(factory, clock.now + 1000), false);
  assert.match(updateStatus(factory).note, /local changes/);
  assert.equal(existsSync(pending(stateDir)), false);
  assert.equal(factory.restarts, 0);
});

test("a restart that cannot happen writes no request", async () => {
  const { factory, state, stateDir } = setup();
  factory.prepareRestart = async () => { throw new ActionError("The worker image x is not on this machine. Build or pull it, then restart."); };
  requestUpdate(factory);
  assert.equal(await driveUpdate(factory, state.now + 1000), false);
  assert.match(updateStatus(factory).note, /not on this machine/);
  assert.equal(existsSync(pending(stateDir)), false);
});

// A signed release (or an unsigned one) behind a stand-in GitHub, and a stand-in docker.
function pinned({ signed = true } = {}) {
  const kit = releaseKit({ version: "0.2.0", signed });
  const calls = [];
  const run = async (command, args) => {
    calls.push([command, ...args].join(" "));
    return { status: 0 };
  };
  return { fetch: kit.fetch, keys: kit.keys, run, calls, asked: kit.asked, digest: JSON.parse(kit.manifest).image.digest };
}

test("Docker isolation pulls the signed release's image before the restart", async () => {
  const { factory, state } = setup({ isolation: "docker" });
  const stand = pinned();
  factory.releaseOptions = { fetch: stand.fetch, keys: stand.keys, run: stand.run };
  requestUpdate(factory);
  assert.equal(await driveUpdate(factory, state.now + 1000), true);
  assert.equal(stand.asked[0], "https://github.com/jaiphlang/factory/releases/download/v0.2.0/release.json");
  assert.deepEqual(stand.calls, [`docker pull ghcr.io/jaiphlang/factory-worker@${stand.digest}`]);
  assert.equal(factory.restarts, 1);
});

test("an image that cannot be verified is not pulled, and the update goes on for the launcher to build the image", async () => {
  const { factory, state, stateDir } = setup({ isolation: "docker" });
  const stand = pinned({ signed: false });
  factory.releaseOptions = { fetch: stand.fetch, keys: stand.keys, run: stand.run };
  requestUpdate(factory);
  assert.equal(await driveUpdate(factory, state.now + 1000), true);
  assert.deepEqual(stand.calls, []);
  assert.equal(existsSync(pending(stateDir)), true);
});

test("host isolation asks for no pin at all", async () => {
  const { factory, state } = setup({ isolation: "host" });
  const stand = pinned();
  factory.releaseOptions = { fetch: stand.fetch, run: stand.run };
  requestUpdate(factory);
  assert.equal(await driveUpdate(factory, state.now + 1000), true);
  assert.deepEqual(stand.asked, []);
});
