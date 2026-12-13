// Who built a release: the proof an automatic update needs before it reads
// the new tree. The release's manifest must be signed by a pinned release key
// (signed-release.mjs), and the tag must peel to the commit it names. The
// caller moves to that commit, not to the tag name. No network fails
// closed. See docs/updating.md.

import { execFileSync } from "node:child_process";

import { fetchSignedRelease } from "./signed-release.mjs";
import { RELEASE_TAG } from "./update.mjs";

const COMMIT = /^[0-9a-f]{40,64}$/;

const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;

// true when `next` is a later patch of the same major.minor as `current`.
export function isNewerPatch(current, next) {
  const [a, b] = [VERSION.exec(current), VERSION.exec(next)];
  return Boolean(a && b && a[1] === b[1] && a[2] === b[2] && Number(b[3]) > Number(a[3]));
}

const defaultGit = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

// The commit `tag` peels to, or null. A tag that is not in this checkout is
// fetched by name first (objects only, nothing is checked out).
export function peelTag(home, tag, git = defaultGit) {
  const peel = () => git(home, ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`]);
  try {
    return peel();
  } catch {
    // Not here yet: ask the remote for that one tag.
  }
  try {
    git(home, ["fetch", "--no-tags", "--quiet", "origin", `refs/tags/${tag}:refs/tags/${tag}`]);
    return peel();
  } catch {
    return null;
  }
}

// { via, commit } when the release of `tag` is signed and the tag peels to
// its commit, else { error } with one plain sentence. Nothing of the new
// tree is read.
export async function verifyProvenance({ home, tag, fetch = globalThis.fetch, keys, git = defaultGit } = {}) {
  if (!RELEASE_TAG.test(String(tag))) return { error: "The release tag is not a version number, so this version stays in place." };
  const commit = peelTag(home, tag, git);
  if (!commit || !COMMIT.test(commit)) return { error: `${tag} cannot be found in this checkout, so this version stays in place.` };
  const signed = await fetchSignedRelease(tag.slice(1), { fetch, keys });
  if (signed.error) return { error: `${signed.error} This version stays in place.` };
  if (signed.manifest.commit !== commit) return { error: `${tag} does not point at the commit its signed release names, so this version stays in place.` };
  return { via: "signed release", commit };
}

// true while `tag` still peels to `commit`: checked again just before the
// restart, so a tag moved after verification is not installed.
export function tagStillAt({ home, tag, commit, git = defaultGit }) {
  try {
    return git(home, ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`]) === commit;
  } catch {
    return false;
  }
}
