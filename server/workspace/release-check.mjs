// What the factory knows about a newer release, kept in memory so the status
// never runs git or the network: the install kind, the cached GitHub release
// with its changelog, and the one reason Update is off, if there is one.
// The daily check is one GET of the public GitHub Releases document; see
// docs/updating.md for what is sent. update_check: false sends nothing, and
// neither does the demo. Update is offered only under the factory's own
// launcher, on a clean release install or a global npm install the factory's
// user can write, when the release's manifest is signed by a pinned release
// key (signed-release.mjs).

import { execFile, execFileSync } from "node:child_process";

import { UpgradeError, readUpgradeManifest, refuseUpgradeFrom, upgradeSummary } from "../core/upgrade.mjs";
import { npmUpdateBlocker } from "./npm-install.mjs";
import { detectInstall, offeredVersion, registryHeaders } from "./npm-update.mjs";
import { RELEASE_REPOSITORY, getFollowing } from "./release-http.mjs";
import { fetchSignedRelease, upgradeText } from "./signed-release.mjs";
import { RELEASE_TAG, releaseTag } from "./update.mjs";

export const RELEASES_URL = `https://api.github.com/repos/${RELEASE_REPOSITORY}/releases/latest`;
export const CHECK_EVERY_MS = 24 * 60 * 60 * 1000;
export const POLL_EVERY_MS = 30 * 1000;
const NOTES_MAX = 4000;

const defaultGit = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const KIND_REASON = {
  dirty: "This install has local changes, so it is not updated from here. Discard them to update.",
  development: "This install follows a branch, not a release, so update it with git.",
  other: "This install is not a git checkout of a release, so update it where you installed it.",
};
const UNSUPERVISED = "Start the factory with jaiph-factory start, without FACTORY_SUPERVISED=1, to update from here: its launcher installs the update and goes back if the new version is not healthy.";

// release: detached at exactly one vX.Y.Z with no changes to tracked files;
// dirty: that, with changes; development: any other git checkout; npm; other.
export function installKind(home, git = defaultGit) {
  const tag = releaseTag(home, git);
  if (tag) {
    let dirty = false;
    try {
      dirty = git(home, ["status", "--porcelain", "--untracked-files=no"]) !== "";
    } catch {
      dirty = true;
    }
    return { kind: dirty ? "dirty" : "release", tag };
  }
  const found = detectInstall(home, { git });
  return { kind: found === "git" ? "development" : found, tag: null };
}

function tidy(text) {
  const clean = String(text ?? "").replace(/\r/g, "").replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, "").trim();
  return clean.length > NOTES_MAX ? `${clean.slice(0, NOTES_MAX)}…` : clean;
}

// The newest release if it is newer than `current`, else null. Draft and
// pre-release answers are not offered to a stable install.
export function readRelease(document, current) {
  const tag = document?.tag_name;
  if (typeof tag !== "string" || !RELEASE_TAG.test(tag) || document.draft === true) return null;
  const version = offeredVersion(current, tag.slice(1));
  if (!version) return null;
  return { version, tag, notes: tidy(document.body), url: `https://github.com/${RELEASE_REPOSITORY}/releases/tag/${tag}` };
}

// The upgrade manifest of a signed release: { manifest, release } or { error }.
// `manifest` is what core/upgrade.mjs returned, so its rules all apply.
export async function signedUpgrade(version, options) {
  const signed = await fetchSignedRelease(version, options);
  if (signed.error) return { error: signed.error };
  const text = upgradeText(signed.manifest);
  if (!text) return { error: `Release v${version} carries no upgrade information, so it is not offered as an update.` };
  try {
    return { manifest: readUpgradeManifest(text, { attested: true }), release: signed.manifest };
  } catch (error) {
    if (error instanceof UpgradeError) return { error: error.message };
    throw error;
  }
}

export class ReleaseWatch {
  constructor({ home, version, stateDir, enabled = true, supervised = false, log = () => {}, fetch = globalThis.fetch, keys, git = defaultGit, npmBlocker = npmUpdateBlocker, timers = true }) {
    Object.assign(this, { home, version, stateDir, enabled, supervised, log, fetch, keys, git, npmBlocker, timers });
    this.kind = "other";
    this.npmBlocked = null;
    this.tag = null;
    this.release = null;
    this.verified = null;
    this.head = "";
    this.busy = Promise.resolve();
    this.handles = [];
  }

  // Reads the install and starts the clocks: the check now and every day,
  // and a poll of one rev-parse every 30 s that reads the install again only
  // when the checkout moved. Nothing runs when the check is off.
  start() {
    if (!this.enabled) return this;
    this.refreshInstall();
    this.head = this.readHead();
    void this.check();
    if (this.timers) {
      this.handles.push(setInterval(() => void this.check(), CHECK_EVERY_MS), setInterval(() => void this.poll(), POLL_EVERY_MS));
      for (const handle of this.handles) handle.unref?.();
    }
    return this;
  }

  stop() {
    for (const handle of this.handles) clearInterval(handle);
    this.handles = [];
  }

  readHead() {
    try {
      return this.git(this.home, ["rev-parse", "HEAD", "--symbolic-full-name", "HEAD"]);
    } catch {
      return "";
    }
  }

  // The poll runs git without blocking the server.
  poll() {
    return new Promise((done) => {
      execFile("git", ["rev-parse", "HEAD", "--symbolic-full-name", "HEAD"], { cwd: this.home, encoding: "utf8" }, (error, out) => {
        const head = error ? "" : out.trim();
        if (head === this.head) return done();
        this.head = head;
        this.reload().then(done, done);
      });
    });
  }

  refreshInstall() {
    try {
      ({ kind: this.kind, tag: this.tag } = installKind(this.home, this.git));
      this.npmBlocked = this.kind === "npm" ? this.npmBlocker(this.home) : null;
    } catch {
      this.kind = "other";
      this.tag = null;
    }
  }

  // A clean release checkout, or a global npm install the user can write.
  installable() {
    return this.kind === "release" || (this.kind === "npm" && !this.npmBlocked);
  }

  // The install kind again and, for a release that could be installed here,
  // the verified upgrade.json. Calls queue so two never overlap.
  reload() {
    this.busy = this.busy.then(() => this.verify()).catch((error) => this.log(`release check: ${String(error?.message ?? error).split("\n")[0]}`));
    return this.busy;
  }

  async verify() {
    this.refreshInstall();
    const release = this.release;
    if (!release || !this.installable() || !this.supervised) return;
    if (this.verified?.version === release.version && !this.verified.error) return;
    const result = await signedUpgrade(release.version, { fetch: this.fetch, keys: this.keys });
    this.verified = { version: release.version, ...result };
    if (result.error) this.log(`release check: ${result.error}`);
  }

  // The daily check. A failure is one log line; the last answer stays.
  check() {
    if (!this.enabled) return Promise.resolve();
    this.busy = this.busy.then(async () => {
      try {
        const answer = await getFollowing(RELEASES_URL, {
          fetch: this.fetch,
          headers: { accept: "application/vnd.github+json", "user-agent": registryHeaders(this.version)["user-agent"] },
        });
        if (!answer.ok) throw new Error(`GitHub returned HTTP ${answer.status}`);
        this.release = readRelease(await answer.json(), this.version);
        if (!this.release) this.verified = null;
      } catch (error) {
        this.log(`release check: could not read the latest release (${String(error?.message ?? error).split("\n")[0]})`);
        return;
      }
      await this.verify();
    }).catch((error) => this.log(`release check: ${String(error?.message ?? error).split("\n")[0]}`));
    return this.busy;
  }

  // The one plain reason Update is off, or null.
  blocker() {
    if (!this.release) return null;
    if (this.kind === "npm" && this.npmBlocked) return this.npmBlocked;
    if (!this.installable()) return KIND_REASON[this.kind] ?? KIND_REASON.other;
    if (!this.supervised) return UNSUPERVISED;
    if (this.verified?.version !== this.release.version) return "The update is still being verified.";
    if (this.verified.error) return this.verified.error;
    return refuseUpgradeFrom(this.verified.manifest, this.version);
  }

  // What the status shows, from memory: null with no newer release.
  snapshot() {
    if (!this.release) return null;
    const blocker = this.blocker();
    const manifest = this.verified?.manifest ?? null;
    return {
      version: this.release.version,
      tag: this.release.tag,
      url: this.release.url,
      notes: this.release.notes,
      current: this.version,
      install: this.kind,
      can_update: blocker === null,
      blocker,
      summary: manifest && !blocker ? upgradeSummary(manifest) : "",
      manual_steps: manifest && !blocker ? [...manifest.manual_steps] : [],
    };
  }

  // The tag Update moves to, or null when it is off.
  target() {
    return this.release && this.blocker() === null ? this.release.tag : null;
  }
}
