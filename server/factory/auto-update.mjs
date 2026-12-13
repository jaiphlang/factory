// The opt-in automatic patch update (factory.json: "auto_update": "patch").
// Each tick, for a newer patch of this major.minor on a release install or a
// writable global npm install under the factory's launcher, it verifies who
// signed the release (workspace/signed-release.mjs, the same check for a
// checkout and a package), then waits until no run is in flight and writes
// pending-update.json for the launcher. This process never checks out,
// installs or runs the new version. A refusal is one sentence in Activity and on Settings,
// and is tried again after an hour. See docs/updating.md.

import { allowsAutoUpdate } from "../core/upgrade.mjs";
import { isNewerPatch, tagStillAt, verifyProvenance } from "../workspace/index.mjs";
import { noteUpdate, restartForRelease } from "./release-update.mjs";

export const RETRY_MS = 60 * 60 * 1000;

// One sentence in Activity, once per distinct reason; always false.
async function refuse(factory, state, sentence) {
  state.refused = sentence;
  state.at = factory.clock.wall();
  if (state.noted !== sentence) await noteUpdate(factory, `automatic update refused: ${sentence}`);
  state.noted = sentence;
  return false;
}

async function prove(factory, state) {
  const { config, releaseOptions } = factory;
  const found = await verifyProvenance({ home: config.home, tag: state.tag, ...releaseOptions });
  if (found.error) {
    await refuse(factory, state, found.error);
    return;
  }
  state.proven = found;
}

// Called each tick after the manual update. It never holds work back while
// it waits, and returns true only while it restarts the factory.
export async function driveAutoUpdate(factory, nowMs) {
  const { config } = factory;
  const watch = factory.releaseWatch;
  const release = watch?.release;
  if (config.autoUpdate !== true || !release || factory.updateWait) return false;
  if (!watch.installable() || !watch.supervised || !isNewerPatch(config.version, release.version)) return false;
  if (factory.autoUpdate?.tag !== release.tag) factory.autoUpdate = { tag: release.tag };
  const state = factory.autoUpdate;
  if (state.refused && nowMs - state.at < RETRY_MS) return false;
  if (state.refused) Object.assign(state, { refused: "", proven: null });
  // An npm package is proven by the signed release, which restartForRelease
  // checks against the package before it writes the request.
  if (!state.proven && watch.kind === "npm") state.proven = { via: "signed release", commit: null };
  if (!state.proven) {
    state.verifying ??= prove(factory, state).finally(() => { state.verifying = null; });
    return false;
  }
  if (factory.store.state.active.length > 0) return false;
  watch.refreshInstall();
  const blocker = watch.blocker();
  if (blocker === "The update is still being verified.") return false;
  if (blocker) return refuse(factory, state, blocker);
  if (!allowsAutoUpdate(watch.verified.manifest)) return refuse(factory, state, `${release.tag} needs you (a manual step, a workflow change or a breaking change), so update it yourself.`);
  const { commit } = state.proven;
  if (commit && !tagStillAt({ home: config.home, tag: release.tag, commit })) return refuse(factory, state, `${release.tag} changed after it was verified, so this version stays in place.`);
  factory.updateWait = { since: factory.clock.wall(), restarting: true };
  try {
    await restartForRelease(factory, release, commit);
  } catch (error) {
    factory.updateWait = null;
    return refuse(factory, state, `${String(error.message).split("\n")[0]}`);
  }
  const next = commit ? `check out ${commit.slice(0, 12)}` : "install the verified package";
  await noteUpdate(factory, `updating to ${release.version} automatically (${state.proven.via}): restarting for the launcher to ${next}`);
  factory.requestRestart?.();
  return true;
}
