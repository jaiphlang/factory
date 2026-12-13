// The repository side of the factory: where things live on disk, the
// factory's own clone, the files under .jaiph, skills, the run journal,
// graphs, the affected-test selection, and rollback of a release update.
// This file is the package's only public entry; import from here, not from
// the files next to it.

export { ContextRepos, LandedTree, mountable, validateContext } from "./context.mjs";
export {
  DEFAULT_WORKER_IMAGE, FACTORY_HOME, FACTORY_VERSION, POLICY_KEYS, RESTART_EXIT, adoptPolicyKeys, applyBehaviour, legacyNotes, loadBehaviour, loadConfig, migratePolicy, resolveMaxAgents, resolveWorkerImage, savedWorkerImage,
  stateDirOf, validateChildren, validatePolicy, validateWorkerImage,
  assertKnown, looseLanding, mergeFactory, overlayKeys, readLocal, writeLocalFile,
  // The UI token, re-exported by config.mjs, which resolves it.
  announceToken, createToken, readToken, tokenFile,
} from "./config.mjs";
// Accounts: the factory.json setting, the OAuth client secret, and the one constant-time token comparison.
export { normalizeAccounts, readClientSecret } from "./accounts.mjs";
export { sameToken } from "./token.mjs";
export { ApiTokens } from "./api-tokens.mjs";
// The workflows' way to the API, written by main.mjs once the server listens.
export { makeFlowsToken, writeApiFile } from "../core/api-file.mjs";
export { Files, checkPath } from "./files.mjs";
export { graphOf, resolveSource } from "./graph.mjs";
// Release-update rollback and the launcher lock live in their own files and
// pass through init.mjs: this file is at the import cap.
export {
  checkPendingUpdate, childEnv, classifyLauncher, clearRestartMarker, detectCheck, envStamp, forgetLauncher, initRepository, noteChildEnv, openLauncher, openUpdate, processCommand, recordPath, releaseTag, requestLauncher, rollbackBackupName, settleUpdate, socketPathFor, takeRestartMarker, writeRestartMarker,
} from "./init.mjs";
export {
  RELEASE_REGISTRY, RELEASE_REPOSITORY, UPGRADE_ASSET, WORKER_IMAGE_ASSET, localImageInputs, prefetchReleasedImage, pullReleasedImage, releaseAssetUrl, releasedWorkerImage,
  publishDecision, releaseNotes, workerImageInputs,
} from "./release.mjs";
// The cached release, the install kind and the reason Update is off (kept in memory for the status).
export { isNewerPatch, tagStillAt, verifyProvenance } from "./provenance.mjs";
export { KEYS_FILE, fetchSignedRelease, postQuantumAvailable, readReleaseKeys, verifySignedRelease } from "./signed-release.mjs";
export { ReleaseWatch, installKind } from "./release-check.mjs";
export { checkNpmRelease, detectInstall, npmUpdate, updateCheckEnabled } from "./npm-update.mjs";
export { fetchVerifiedPackage, npmUpdateBlocker } from "./npm-install.mjs";
export { Repo, commitFactoryFile, sha256 } from "./repo.mjs";
export { CRASH_EXIT, installCrashHandler, restartPlan, takeCrashNote, writeCrashNote } from "./crash.mjs";
export { RemoteRuns } from "./remote-runs.mjs";
export { RunsReader, SERVED_ENTRY } from "./runs.mjs";
export { SCORERS, checkScorer, parseScorer, readScorer, scorerPath, withMinimum } from "./scorers.mjs";
export { STEPS, Skills } from "./skills.mjs";
