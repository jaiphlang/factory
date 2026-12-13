// What a release publishes besides its tag: the worker image and the notes.
//
// A tagged tree cannot hold the digest of the image built from it, so the
// release's signed manifest names it (release.json, signed-release.mjs):
// `image` is { name, digest, inputs }. "inputs" is workerImageInputs() of the
// tagged tree. The launcher uses the released image only when the manifest is
// signed by a pinned release key, names an image under RELEASE_REGISTRY by
// digest, and was built from the same Dockerfile; it builds the image itself
// otherwise. `docker pull` by digest checks the content. See docs/releases.md.

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { fetchSignedRelease } from "./signed-release.mjs";
export { RELEASE_REPOSITORY, getFollowing, releaseAssetUrl } from "./release-http.mjs";

// What releases before 0.1.3 published for the factories that still read
// them; release.yml writes both until those factories are gone.
export const WORKER_IMAGE_ASSET = "worker-image.json";
export const UPGRADE_ASSET = "upgrade.json";
// The only registry path a released image may come from.
export const RELEASE_REGISTRY = "ghcr.io/jaiphlang/";

// The files the worker image is built from. The factory's own files are
// mounted at run time, so only the Dockerfile decides what the image holds.
const IMAGE_INPUTS = ["docker/Dockerfile"];

// A short hash of the image's inputs; the image carries it as the label
// jaiph-factory.inputs, and a release records it in its manifest.
export function workerImageInputs(home) {
  const hash = createHash("sha256");
  for (const file of IMAGE_INPUTS) hash.update(file).update(readFileSync(join(home, file)));
  return hash.digest("hex").slice(0, 16);
}

// The worker image of release v<version>, from its signed manifest:
// { reference, inputs } with reference = name@digest, or { error }.
export async function releasedWorkerImage(version, { fetch = globalThis.fetch, keys } = {}) {
  const signed = await fetchSignedRelease(version, { fetch, keys });
  if (signed.error) return { error: signed.error };
  const { name, digest, inputs } = signed.manifest.image;
  if (!name.startsWith(RELEASE_REGISTRY)) return { error: `release v${version} names an image outside ${RELEASE_REGISTRY}` };
  return { reference: `${name}@${digest}`, inputs };
}

// The jaiph-factory.inputs label of a local image, or null when it is missing.
export function localImageInputs(image, run = runCommand) {
  const inspect = run("docker", ["image", "inspect", "--format", "{{index .Config.Labels \"jaiph-factory.inputs\"}}", image]);
  return inspect.status === 0 ? String(inspect.stdout).trim() : null;
}

// Pulls the worker image release v<version> published and tags it `image`,
// failing closed: true only when the signed manifest names it and it was
// built from the Dockerfile whose inputs are `want`. Otherwise it logs one
// sentence and returns false, the local image untouched; the caller builds.
export async function pullReleasedImage({ image, want, version, fetch = globalThis.fetch, keys, run = runCommand, log = console.error }) {
  const released = await releasedWorkerImage(version, { fetch, keys });
  const refuse = (reason) => {
    log(`jaiph-factory: not using the worker image of release v${version}: ${reason}`);
    return false;
  };
  if (released.error) return refuse(released.error);
  if (released.inputs !== want) return refuse("it was built from another docker/Dockerfile");
  log(`jaiph-factory: pulling the signed worker image of release v${version}: ${released.reference}`);
  if (run("docker", ["pull", released.reference], { inherit: true }).status !== 0) return refuse("docker pull failed");
  if (localImageInputs(released.reference, run) !== want) return refuse("the pulled image has another jaiph-factory.inputs label");
  return run("docker", ["tag", released.reference, image], { inherit: true }).status === 0 || refuse("docker tag failed");
}

// The image of release v<version> on this machine before the launcher asks
// for it: { pulled: true } when the signed one was pulled, else { note } with
// one reason. A miss is not fatal: the launcher then builds the image itself.
export async function prefetchReleasedImage({ version, fetch = globalThis.fetch, keys, run = runAsync }) {
  const released = await releasedWorkerImage(version, { fetch, keys });
  if (released.error) return { pulled: false, note: `the worker image of release v${version} was not pulled: ${released.error}` };
  if ((await run("docker", ["pull", released.reference], { timeout: 15 * 60 * 1000 })).status !== 0) return { pulled: false, note: `the worker image of release v${version} was not pulled: docker pull failed` };
  return { pulled: true, reference: released.reference };
}

// The same as runCommand without blocking the server while it runs.
export function runAsync(command, args, { timeout } = {}) {
  return new Promise((done) => {
    let stderr = "";
    const child = spawn(command, args, { stdio: ["ignore", "ignore", "pipe"] });
    const timer = timeout ? setTimeout(() => child.kill("SIGKILL"), timeout) : null;
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-2000); });
    child.on("error", (error) => { clearTimeout(timer); done({ status: null, stderr, error }); });
    child.on("close", (status) => { clearTimeout(timer); done({ status, stderr }); });
  });
}

export function runCommand(command, args, { inherit = false, timeout } = {}) {
  return spawnSync(command, args, { encoding: "utf8", stdio: inherit ? "inherit" : "pipe", timeout });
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
