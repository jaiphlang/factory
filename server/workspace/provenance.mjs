// Who built a release: the proof an automatic update needs before it reads
// the new tree. Two proofs, either is enough, and each is judged by exit
// status only (never by the wording of git, OpenSSH or gh):
//
//   - a tag that `git verify-tag` accepts against the pinned signers file
//     (gpg.format=ssh), whose annotation names that tag and which peels to
//     the release commit;
//   - `gh attestation verify` of worker-image.json for this tag, from the
//     release workflow, for that same commit and ref.
//
// Both return the commit the tag peels to. The caller moves to that commit,
// not to the tag name. Missing tools and no network fail closed. See
// docs/updating.md.

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { WORKER_IMAGE_ASSET, getFollowing, releaseAssetUrl, runAsync, verifyAttestation } from "./release.mjs";
import { RELEASE_TAG } from "./update.mjs";

// The release keys, pinned in the checkout that is running: ssh-keygen's
// allowed-signers format, one line per key for namespace "git".
export const SIGNERS_FILE = "release/allowed_signers";

const COMMIT = /^[0-9a-f]{40,64}$/;

const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;

// true when `next` is a later patch of the same major.minor as `current`.
export function isNewerPatch(current, next) {
  const [a, b] = [VERSION.exec(current), VERSION.exec(next)];
  return Boolean(a && b && a[1] === b[1] && a[2] === b[2] && Number(b[3]) > Number(a[3]));
}

const defaultGit = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const unsigned = (tag) => `${tag} is not signed by the trusted release key, so this version stays in place.`;
const failedAttestation = (tag) => `The release attestation of ${tag} does not match this release, so this version stays in place.`;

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

// true when the tag is an annotated tag named `tag` whose signature git
// accepts for a key in `signers` (exit status 0). The annotation's own name
// is checked so a signed older tag cannot be pushed again under a new name.
export function signedTagAccepted({ home, tag, signers, git = defaultGit }) {
  try {
    const [kind, name] = git(home, ["for-each-ref", "--format=%(objecttype) %(tag)", `refs/tags/${tag}`]).split(" ");
    if (kind !== "tag" || name !== tag) return false;
    git(home, ["-c", "gpg.format=ssh", "-c", `gpg.ssh.allowedSignersFile=${signers}`, "verify-tag", `refs/tags/${tag}`]);
    return true;
  } catch {
    return false;
  }
}

// worker-image.json of the release, attested for this tag and commit.
// "absent" when there was nothing to check (no asset, no gh, no network),
// "failed" when gh ran and refused, null when it holds.
async function attestedImage({ tag, commit, fetch, run }) {
  const version = tag.slice(1);
  let text;
  try {
    const answer = await getFollowing(releaseAssetUrl(version, WORKER_IMAGE_ASSET), { fetch });
    if (!answer.ok) return "absent";
    text = await answer.text();
  } catch {
    return "absent";
  }
  const dir = mkdtempSync(join(tmpdir(), "factory-provenance-"));
  try {
    const file = join(dir, WORKER_IMAGE_ASSET);
    writeFileSync(file, text);
    const refused = await verifyAttestation({ subject: file, version, run, tag, commit, fetch });
    if (refused === null) return null;
    return refused.startsWith("gh is not installed") ? "absent" : "failed";
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// { via, commit } when the release of `tag` has a proof, else { error } with
// one plain sentence. Nothing of the new tree is read.
export async function verifyProvenance({ home, tag, signers = join(home, SIGNERS_FILE), fetch = globalThis.fetch, run = runAsync, git = defaultGit } = {}) {
  if (!RELEASE_TAG.test(String(tag))) return { error: "The release tag is not a version number, so this version stays in place." };
  const commit = peelTag(home, tag, git);
  if (!commit || !COMMIT.test(commit)) return { error: `${tag} cannot be found in this checkout, so this version stays in place.` };
  if (signedTagAccepted({ home, tag, signers, git })) return { via: "signed tag", commit };
  const attestation = await attestedImage({ tag, commit, fetch, run });
  if (attestation === null) return { via: "attestation", commit };
  return { error: attestation === "failed" ? failedAttestation(tag) : unsigned(tag) };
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
