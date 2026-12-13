// The maintainer's side of a signed release (bin/release): the manifest CI
// writes, the checks made before signing it, and the upload of the
// signature. Signing happens on the maintainer's machine, never in CI, so a
// stolen CI or GitHub credential cannot sign a release. See docs/releases.md.

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

import { RELEASE_REPOSITORY, getFollowing, releaseAssetUrl, workerImageInputs } from "./release.mjs";
import { MANIFEST_ASSET, buildManifest, keyFingerprint, parseManifest, sha512Hex } from "./signed-release.mjs";
import { previousReleaseTag, upgradeManifestFor } from "./upgrade-manifest.mjs";

// Paths whose change since the previous release needs the maintainer's
// explicit yes: the workflows decide what CI builds and signs off on, the
// Dockerfile what the image holds, and keys.json whom later factories trust.
export const GUARDED = { ci: [".github/", "docker/"], keys: ["release/keys.json"] };

const defaultGit = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

// release.json for the checkout at `home`: HEAD's commit, the packed tarball
// by sha512, the pushed image, and the upgrade fields (none for a prerelease).
export function manifestFor({ home, version, changelog, tarballFile, image, git = defaultGit }) {
  const commit = git(home, ["rev-parse", "HEAD"]);
  let upgrade = null;
  if (!version.includes("-")) {
    const { version: _, ...fields } = JSON.parse(upgradeManifestFor({ home, version, changelog, git }));
    upgrade = fields;
  }
  return buildManifest({ version, commit, tarball: readFileSync(tarballFile), image, upgrade });
}

// The files of an npm tarball: { "package/<path>": sha256 hex }. Reads ustar
// and PAX path records, which is what npm pack writes.
export function tarballFiles(gz) {
  const tar = gunzipSync(gz);
  const files = {};
  let pax = null;
  for (let at = 0; at + 512 <= tar.length;) {
    const header = tar.subarray(at, at + 512);
    if (header.every((byte) => byte === 0)) break;
    const text = (from, to) => header.subarray(from, to).toString("utf8").replace(/\0.*$/s, "");
    const size = parseInt(text(124, 136).trim() || "0", 8);
    const type = text(156, 157) || "0";
    const body = tar.subarray(at + 512, at + 512 + size);
    const prefix = text(345, 500);
    const name = pax ?? (prefix ? `${prefix}/${text(0, 100)}` : text(0, 100));
    if (type === "x") pax = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString("utf8"))?.[1] ?? null;
    else {
      if (type === "0") files[name] = sha512Hex(body).slice(0, 64);
      pax = null;
    }
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

// npm pack of `commit` in a fresh worktree of `home`: the tarball's files,
// and the worker image inputs of that tree.
function rebuild(home, commit, git) {
  const dir = mkdtempSync(join(tmpdir(), "release-rebuild-"));
  const tree = join(dir, "tree");
  try {
    git(home, ["worktree", "add", "--quiet", "--detach", tree, commit]);
    execFileSync("npm", ["pack", "--silent", "--ignore-scripts", "--pack-destination", dir], { cwd: tree, stdio: ["ignore", "pipe", "pipe"] });
    const packed = readdirSync(dir).find((name) => name.endsWith(".tgz"));
    return { files: tarballFiles(readFileSync(join(dir, packed))), inputs: workerImageInputs(tree) };
  } finally {
    try {
      git(home, ["worktree", "remove", "--force", tree]);
    } catch {
      // The temp directory goes below either way.
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

function differences(ours, theirs) {
  const paths = new Set([...Object.keys(ours), ...Object.keys(theirs)]);
  return [...paths].filter((path) => ours[path] !== theirs[path]).sort();
}

// What the maintainer is about to sign, checked against what they hold:
// the manifest from the GitHub release against their own checkout. The
// commit must already be on their local `main`; the tarball must hold
// exactly the files npm pack makes from that commit here; the image must be
// built from that commit's Dockerfile; and the workflows, the Dockerfile and
// release/keys.json must be unchanged since the previous release unless the
// maintainer allows it. { text, manifest, previous, log, keys, problems }.
export async function prepareSigning({ home, tag, allow = {}, fetch = globalThis.fetch, git = defaultGit, repository = RELEASE_REPOSITORY, pack = rebuild }) {
  const version = tag.replace(/^v/, "");
  const problems = [];
  const read = async (name, binary) => {
    const answer = await getFollowing(releaseAssetUrl(version, name, repository), { fetch, timeoutMs: 120000 });
    if (!answer.ok) throw new Error(`${name} is not on release ${tag} (HTTP ${answer.status})`);
    return binary ? Buffer.from(await answer.arrayBuffer()) : answer.text();
  };
  const text = await read(MANIFEST_ASSET, false);
  const manifest = parseManifest(text);
  if (manifest.tag !== tag) problems.push(`release.json is for ${manifest.tag}, not ${tag}`);
  const { commit } = manifest;
  const has = (ref) => {
    try {
      git(home, ["cat-file", "-e", `${ref}^{commit}`]);
      return true;
    } catch {
      return false;
    }
  };
  if (!has(commit)) {
    problems.push(`${commit} is not in this checkout; pull main and look at it first`);
    return { text, manifest, previous: null, log: [], keys: null, problems };
  }
  try {
    git(home, ["merge-base", "--is-ancestor", commit, "refs/heads/main"]);
  } catch {
    problems.push(`${commit} is not on your local main`);
  }
  let local = "";
  try {
    local = git(home, ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`]);
  } catch {
    // A tag only on GitHub is compared through the commit alone.
  }
  if (local && local !== commit) problems.push(`${tag} is ${local} here, but release.json names ${commit}`);
  const previous = previousReleaseTag(git(home, ["tag", "--list", "v*"]).split("\n").filter(Boolean), version);
  let log = [];
  let keys = null;
  if (previous) {
    log = git(home, ["log", "--oneline", `${previous}..${commit}`]).split("\n").filter(Boolean);
    for (const [kind, paths] of Object.entries(GUARDED)) {
      const changed = git(home, ["diff", "--name-only", previous, commit, "--", ...paths]).split("\n").filter(Boolean);
      if (changed.length && !allow[kind]) problems.push(`changed since ${previous}: ${changed.join(", ")} (read the diff, then pass --allow-${kind}-change)`);
    }
    const listed = (ref) => {
      try {
        return (JSON.parse(git(home, ["show", `${ref}:release/keys.json`])).keys ?? []).map((entry) => `${entry.id} ${keyFingerprint(entry)}`);
      } catch {
        return [];
      }
    };
    keys = { before: listed(previous), after: listed(commit) };
  }
  const tarball = await read(manifest.npm.file, true);
  if (sha512Hex(tarball) !== manifest.npm.sha512) problems.push(`${manifest.npm.file} on the release is not the tarball release.json names`);
  const built = pack(home, commit, git);
  const odd = differences(built.files, tarballFiles(tarball));
  if (odd.length) problems.push(`the released tarball differs from npm pack of ${commit.slice(0, 12)} here: ${odd.slice(0, 10).join(", ")}${odd.length > 10 ? ", …" : ""}`);
  if (built.inputs !== manifest.image.inputs) problems.push(`the image was built from another docker/Dockerfile than ${commit.slice(0, 12)}'s`);
  return { text, manifest, previous, log, keys, problems };
}

// Attaches `bytes` to release `tag` as `name`, with a GitHub token that can
// write the repository's releases.
export async function uploadAsset({ tag, name, bytes, token, fetch = globalThis.fetch, repository = RELEASE_REPOSITORY }) {
  const headers = { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "jaiph-factory-release" };
  const found = await fetch(`https://api.github.com/repos/${repository}/releases/tags/${tag}`, { headers });
  if (!found.ok) throw new Error(`GitHub has no release ${tag} (HTTP ${found.status})`);
  const { id } = await found.json();
  const url = `https://uploads.github.com/repos/${repository}/releases/${id}/assets?name=${encodeURIComponent(name)}`;
  const sent = await fetch(url, { method: "POST", headers: { ...headers, "content-type": "application/octet-stream" }, body: bytes });
  if (!sent.ok) throw new Error(`GitHub refused the upload (HTTP ${sent.status}); is ${name} already there?`);
}
