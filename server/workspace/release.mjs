// What a release publishes besides its tag: the worker image and the notes.
//
// A tagged tree cannot hold the digest of the image built from it, so the
// release workflow (.github/workflows/release.yml) publishes it as a release
// asset, worker-image.json, attested together with the image:
//
//   { "version": "0.1.0", "image": "ghcr.io/jaiphlang/factory-worker",
//     "digest": "sha256:<64 hex>", "inputs": "<16 hex>" }
//
// "inputs" is workerImageInputs() of the tagged tree. The launcher uses the
// released image only when it is under RELEASE_REGISTRY, pinned by digest,
// attested by the release workflow for that tag, and built from the same
// Dockerfile; it builds the image itself otherwise. See docs/releases.md.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const RELEASE_REPOSITORY = "jaiphlang/factory";
export const WORKER_IMAGE_ASSET = "worker-image.json";
// The only registry path a released image may come from.
export const RELEASE_REGISTRY = "ghcr.io/jaiphlang/";

// The certificate identity of the release workflow run for tag v<version>:
// what an attestation of that release must be signed by.
export function releaseSigner(version) {
  return `https://github.com/${RELEASE_REPOSITORY}/.github/workflows/release.yml@refs/tags/v${version}`;
}

// The files the worker image is built from. The factory's own files are
// mounted at run time, so only the Dockerfile decides what the image holds.
const IMAGE_INPUTS = ["docker/Dockerfile"];

// A short hash of the image's inputs; the image carries it as the label
// jaiph-factory.inputs, and a release records it in worker-image.json.
export function workerImageInputs(home) {
  const hash = createHash("sha256");
  for (const file of IMAGE_INPUTS) hash.update(file).update(readFileSync(join(home, file)));
  return hash.digest("hex").slice(0, 16);
}

export function releaseAssetUrl(version, name, repository = RELEASE_REPOSITORY) {
  return `https://github.com/${repository}/releases/download/v${version}/${name}`;
}

const FIELDS = {
  version: /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/,
  // A path under RELEASE_REGISTRY, without a tag: lower-case components.
  image: /^ghcr\.io\/jaiphlang(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)+$/,
  digest: /^sha256:[0-9a-f]{64}$/,
  inputs: /^[0-9a-f]{16}$/,
};

// worker-image.json for `version`, checked field by field; throws with the
// reason. `reference` is the image pinned by digest, ready for docker pull.
export function parseWorkerImage(text, version) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`${WORKER_IMAGE_ASSET} is not JSON`);
  }
  if (typeof data?.image === "string" && !data.image.startsWith(RELEASE_REGISTRY)) throw new Error(`${WORKER_IMAGE_ASSET} names an image outside ${RELEASE_REGISTRY}`);
  if (typeof data?.image === "string" && /[:@]/.test(data.image)) throw new Error(`${WORKER_IMAGE_ASSET} names the image with a tag, not only by digest`);
  for (const [key, pattern] of Object.entries(FIELDS)) {
    if (typeof data?.[key] !== "string" || !pattern.test(data[key])) throw new Error(`${WORKER_IMAGE_ASSET} has no valid "${key}"`);
  }
  if (data.version !== version) throw new Error(`${WORKER_IMAGE_ASSET} is for ${data.version}, not ${version}`);
  return { version: data.version, image: data.image, digest: data.digest, inputs: data.inputs, reference: `${data.image}@${data.digest}` };
}

// The worker image release v<version> published, or { error } with one
// plain reason. The request is a plain GET of a public file: no user data.
export async function fetchReleasedWorkerImage(version, { fetch = globalThis.fetch, timeoutMs = 10000 } = {}) {
  const url = releaseAssetUrl(version, WORKER_IMAGE_ASSET);
  try {
    const answer = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
    if (!answer.ok) return { error: `release v${version} has no ${WORKER_IMAGE_ASSET} (HTTP ${answer.status})` };
    return parseWorkerImage(await answer.text(), version);
  } catch (error) {
    return { error: `could not read ${WORKER_IMAGE_ASSET} of release v${version}: ${error.message}` };
  }
}

// The jaiph-factory.inputs label of a local image, or null when it is missing.
export function localImageInputs(image, run = runCommand) {
  const inspect = run("docker", ["image", "inspect", "--format", "{{index .Config.Labels \"jaiph-factory.inputs\"}}", image]);
  return inspect.status === 0 ? String(inspect.stdout).trim() : null;
}

// Pulls the worker image release v<version> published and tags it `image`,
// failing closed: true only when the pin names an image under
// RELEASE_REGISTRY by digest, built from the Dockerfile whose inputs are
// `want`, and `gh attestation verify` proves the release workflow of
// RELEASE_REPOSITORY built it for that tag. Otherwise it logs one sentence
// and returns false, the local image untouched; the caller then builds.
export async function pullReleasedImage({ image, want, version, fetch = globalThis.fetch, run = runCommand, log = console.error }) {
  const released = await fetchReleasedWorkerImage(version, { fetch });
  const refuse = (reason) => {
    log(`jaiph-factory: not using the worker image of release v${version}: ${reason}`);
    return false;
  };
  if (released.error) return refuse(released.error);
  if (released.inputs !== want) return refuse("it was built from another docker/Dockerfile");
  const verify = run("gh", ["attestation", "verify", `oci://${released.reference}`, "--repo", RELEASE_REPOSITORY, "--cert-identity", releaseSigner(version)], { timeout: 120000 });
  if (verify.error?.code === "ENOENT") return refuse("gh is not installed, so its attestation cannot be verified");
  if (verify.status !== 0) return refuse(`its attestation did not verify (${lastLine(verify.stderr || verify.error?.message) || `gh exited ${verify.status}`})`);
  log(`jaiph-factory: pulling the attested worker image of release v${version}: ${released.reference}`);
  if (run("docker", ["pull", released.reference], { inherit: true }).status !== 0) return refuse("docker pull failed");
  if (localImageInputs(released.reference, run) !== want) return refuse("the pulled image has another jaiph-factory.inputs label");
  return run("docker", ["tag", released.reference, image], { inherit: true }).status === 0 || refuse("docker tag failed");
}

function runCommand(command, args, { inherit = false, timeout } = {}) {
  return spawnSync(command, args, { encoding: "utf8", stdio: inherit ? "inherit" : "pipe", timeout });
}

function lastLine(text) {
  return String(text ?? "").trim().split("\n").pop().trim().slice(0, 300);
}

// Whether this tag may be published to npm. All four have to hold: the tag
// is v plus package.json's version, CI passed on the commit, and the release
// attestation is present. A prerelease (a version with "-") publishes as
// next; a stable version publishes as latest. The workflow prints the
// reason and does not publish when this refuses. See docs/releases.md.
export function publishDecision({ tag, version, ciPassed, attested } = {}) {
  const reasons = [];
  if (typeof version !== "string" || version === "") reasons.push("package.json has no version");
  else if (tag !== `v${version}`) reasons.push(`the tag ${tag || "(none)"} is not v${version}, the version in package.json`);
  if (ciPassed !== true) reasons.push("CI did not pass on this commit");
  if (attested !== true) reasons.push("the release attestation is not present");
  if (reasons.length) return { publish: false, reason: reasons.join("; ") };
  const distTag = version.includes("-") ? "next" : "latest";
  return { publish: true, tag: distTag, args: ["--tag", distTag] };
}

// The notes of one version in CHANGELOG.md: the lines under its "## "
// heading ("## 0.1.0", "## [0.1.0]" or "## 0.1.0 - <date>"), up to the next
// one. Throws when the version has no section or the section is empty.
export function releaseNotes(changelog, version) {
  const lines = String(changelog).split("\n");
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const heading = new RegExp(`^## \\[?v?${escaped}\\]?(?:\\s+-\\s+.*)?\\s*$`);
  const start = lines.findIndex((line) => heading.test(line));
  if (start === -1) throw new Error(`CHANGELOG.md has no section for ${version}`);
  const end = lines.findIndex((line, index) => index > start && /^## /.test(line));
  const notes = lines.slice(start + 1, end === -1 ? undefined : end).join("\n").trim();
  if (!notes) throw new Error(`the ${version} section of CHANGELOG.md is empty`);
  return `${notes}\n`;
}
