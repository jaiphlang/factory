// Update to a newer release from the UI. The release itself (the check, the
// install kind, the reason Update is off) is in workspace/release-check.mjs
// and is read from memory. This file is what Update does: wait until no run
// is in flight, hold back new work while it waits, give up after 30 minutes,
// pull the release's worker image pin under Docker isolation, then write
// pending-update.json and restart for the launcher to check out the tag, or,
// on an npm install, to install the package this process verified.
// It never stops a run. See docs/updating.md.

import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { ActionError } from "../core/errors.mjs";
import { ReleaseWatch, fetchVerifiedPackage, prefetchReleasedImage } from "../workspace/index.mjs";

export const UPDATE_WAIT_MS = 30 * 60 * 1000;
const GAVE_UP = "The update waits until no run is in flight. It stopped holding back new work after 30 minutes; press Update to wait again.";

// Starts the release check. The demo and update_check: false make no request.
export function startReleaseWatch(factory, options = {}) {
  const { config } = factory;
  if (config.demo || config.updateCheck === false) return null;
  factory.releaseWatch = new ReleaseWatch({
    home: config.home, version: config.version, supervised: config.launched === true, stateDir: config.stateDir, log: (line) => factory.log(line), ...options,
  }).start();
  return factory.releaseWatch;
}

export function stopReleaseWatch(factory) {
  factory.releaseWatch?.stop();
}

export async function noteUpdate(factory, text, by = "factory") {
  await factory.store.logDispatch({ at: new Date().toISOString(), kind: "control", note: text, by });
}

// The status: the release with its changelog and the reason Update is off,
// the wait in progress, and what the last wait ended with. null: no newer release.
export function updateStatus(factory) {
  const release = factory.releaseWatch?.snapshot() ?? null;
  if (!release) return null;
  const wait = factory.updateWait;
  return {
    ...release,
    waiting: wait ? { since: new Date(wait.since).toISOString() } : null,
    note: wait ? "" : factory.updateNote ?? "",
    auto_refused: factory.autoUpdate?.tag === release.tag ? factory.autoUpdate.refused ?? "" : "",
  };
}

// Update clicked: wait for the factory to be idle. Refused with the plain
// reason when Update is off.
export async function requestUpdate(factory, by = "human") {
  const release = factory.releaseWatch?.snapshot() ?? null;
  if (!release) throw new ActionError("There is no newer release to update to.");
  if (release.blocker) throw new ActionError(release.blocker);
  if (factory.updateWait) return;
  factory.updateNote = "";
  factory.updateWait = { since: factory.clock.wall() };
  await noteUpdate(factory, `update to ${release.version} requested; it waits until no run is in flight and nothing new starts meanwhile`, by);
}

export async function cancelUpdate(factory, by = "human") {
  if (!factory.updateWait) return;
  factory.updateWait = null;
  await noteUpdate(factory, "update cancelled; work resumes", by);
}

// Called each tick before new work starts. True while an update holds new
// work back (waiting, or restarting); false when there is none, or it gave up.
export async function driveUpdate(factory, nowMs) {
  const wait = factory.updateWait;
  if (!wait) return false;
  if (wait.restarting) return true;
  if (factory.store.state.active.length > 0) {
    if (nowMs - wait.since < UPDATE_WAIT_MS) return true;
    factory.updateWait = null;
    factory.updateNote = GAVE_UP;
    await noteUpdate(factory, "update gave up waiting after 30 minutes; runs were still in flight");
    return false;
  }
  return applyUpdate(factory, wait);
}

async function applyUpdate(factory, wait) {
  const stop = async (reason) => {
    factory.updateWait = null;
    factory.updateNote = reason;
    await noteUpdate(factory, `update stopped: ${reason}`);
    return false;
  };
  // The install may have changed while waiting: read it again, here, off the request path.
  const watch = factory.releaseWatch;
  watch.refreshInstall();
  const release = watch.snapshot();
  if (!release) return stop("There is no newer release to update to.");
  if (release.blocker) return stop(release.blocker);
  wait.restarting = true;
  try {
    await restartForRelease(factory, release);
  } catch (error) {
    wait.restarting = false;
    return stop(`${String(error.message).split("\n")[0]}`);
  }
  await noteUpdate(factory, `updating to ${release.version}: restarting for the launcher to ${watch.kind === "npm" ? "install" : "check out"} it`);
  factory.requestRestart?.();
  return true;
}

// Pulls the worker image pin under Docker isolation, then writes the request
// for the launcher (the caller restarts). With `commit` (the automatic update) the
// launcher moves to that exact commit, not to the tag name, and so does Update,
// with the commit of the signed release it verified. An npm install
// downloads the package and verifies its provenance first; the request names
// that file and its digest, and a package that does not verify stops here.
export async function restartForRelease(factory, release, commit) {
  const options = factory.releaseOptions ?? {};
  const request = { tag: release.tag };
  if (factory.releaseWatch?.kind === "npm") {
    const verified = await fetchVerifiedPackage({ version: release.version, stateDir: factory.config.stateDir, ...options });
    if (verified.error) throw new Error(verified.error);
    Object.assign(request, { package: verified.file, sha512: verified.sha512 });
    await noteUpdate(factory, `downloaded the npm package of ${release.version}; it matches the signed release`);
  } else {
    // A checkout moves only to the commit the signed release names; the
    // launcher refuses a tag that does not peel to it.
    const signed = commit ?? factory.releaseWatch?.verified?.release?.commit;
    if (signed) request.commit = signed;
  }
  if (factory.config.isolation === "docker") {
    const pin = await prefetchReleasedImage({ version: release.version, ...options });
    if (pin.note) factory.log(pin.note);
    if (pin.pulled) await noteUpdate(factory, `pulled the worker image of ${release.version}`);
  }
  await factory.prepareRestart("update");
  const file = join(factory.config.stateDir, "pending-update.json");
  writeFileSync(`${file}.tmp`, `${JSON.stringify(request)}\n`);
  renameSync(`${file}.tmp`, file);
}
