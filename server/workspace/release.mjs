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

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { UPGRADE_LIMITS, UpgradeError, readUpgradeManifest } from "../core/upgrade.mjs";

export const RELEASE_REPOSITORY = "jaiphlang/factory";
export const WORKER_IMAGE_ASSET = "worker-image.json";
export const UPGRADE_ASSET = "upgrade.json";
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

// A public GET that follows GitHub's redirect (the asset URL answers 302 and
// the file is on another host) by hand, at most five hops, https only. Only
// a user agent goes along; the answer of the last hop is returned.
export async function getFollowing(url, { fetch = globalThis.fetch, timeoutMs = 10000, headers = {} } = {}) {
  let target = url;
  for (let hop = 0; hop < 6; hop++) {
    const answer = await fetch(target, { method: "GET", redirect: "manual", headers, signal: AbortSignal.timeout(timeoutMs) });
    const to = [301, 302, 303, 307, 308].includes(answer.status) ? answer.headers?.get?.("location") : null;
    if (!to) return answer;
    target = new URL(to, target).href;
    if (!target.startsWith("https://")) throw new Error("a redirect left https");
  }
  throw new Error("too many redirects");
}

// The worker image release v<version> published, or { error } with one
// plain reason (and { status } for an HTTP answer: 404 is a release with no
// pin). The request is a plain GET of a public file: no user data.
export async function fetchReleasedWorkerImage(version, { fetch = globalThis.fetch, timeoutMs = 10000 } = {}) {
  const url = releaseAssetUrl(version, WORKER_IMAGE_ASSET);
  try {
    const answer = await getFollowing(url, { fetch, timeoutMs });
    if (!answer.ok) return { error: `release v${version} has no ${WORKER_IMAGE_ASSET} (HTTP ${answer.status})`, status: answer.status };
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
  const unverified = await verifyAttestation({ subject: `oci://${released.reference}`, version, run, fetch });
  if (unverified) return refuse(unverified);
  log(`jaiph-factory: pulling the attested worker image of release v${version}: ${released.reference}`);
  if (run("docker", ["pull", released.reference], { inherit: true }).status !== 0) return refuse("docker pull failed");
  if (localImageInputs(released.reference, run) !== want) return refuse("the pulled image has another jaiph-factory.inputs label");
  return run("docker", ["tag", released.reference, image], { inherit: true }).status === 0 || refuse("docker tag failed");
}

// The one verifier of a release's attestation, for the image and for
// upgrade.json (and for the automatic update after it): `gh attestation
// verify` proves the release workflow of RELEASE_REPOSITORY built `subject`
// (an oci:// reference or a file) for tag v<version>. null when it holds,
// else one plain reason. Missing gh, offline and a bad attestation all fail.
// With `tag` and `commit` it also pins the ref and the source commit the
// attestation was built from. With `bundle` it reads the attestation from that
// file (npm's provenance of the package, digested with `digestAlg`). Without
// one, given `fetch`, it reads the attestations from GitHub's public API first,
// because gh's own lookup needs `gh auth login`; when that read fails, gh looks
// them up itself.
export async function verifyAttestation({ subject, version, run = runCommand, tag, commit, bundle, digestAlg, fetch }) {
  const pins = tag && commit ? ["--source-ref", `refs/tags/${tag}`, "--source-digest", commit] : [];
  const fetched = bundle ? null : await publicBundle(subject, fetch);
  const file = bundle ?? fetched?.file;
  const from = file ? ["--bundle", file, ...(digestAlg ? ["--digest-alg", digestAlg] : [])] : [];
  let verify;
  try {
    verify = await run("gh", ["attestation", "verify", subject, "--repo", RELEASE_REPOSITORY, "--cert-identity", releaseSigner(version), ...pins, ...from], { timeout: 120000 });
  } finally {
    fetched?.dispose();
  }
  if (verify.error?.code === "ENOENT") return "gh is not installed, so its attestation cannot be verified";
  if (verify.status !== 0) return `its attestation did not verify (${lastLine(verify.stderr || verify.error?.message) || `gh exited ${verify.status}`})`;
  return null;
}

// The digest gh will check `subject` by: an oci:// reference's, or a file's sha256.
function subjectDigest(subject) {
  if (subject.startsWith("oci://")) return subject.split("@")[1] ?? "";
  return `sha256:${createHash("sha256").update(readFileSync(subject)).digest("hex")}`;
}

// The public attestations of `subject` in RELEASE_REPOSITORY as a bundle file
// for gh, or null when they cannot be read.
async function publicBundle(subject, fetch) {
  if (!fetch) return null;
  try {
    const digest = subjectDigest(subject);
    if (!/^sha256:[0-9a-f]{64}$/.test(digest)) return null;
    const answer = await fetch(`https://api.github.com/repos/${RELEASE_REPOSITORY}/attestations/${digest}`, { headers: { accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(10000) });
    if (!answer?.ok) return null;
    const bundles = ((await answer.json())?.attestations ?? []).map((entry) => entry?.bundle).filter(Boolean);
    if (!bundles.length) return null;
    const dir = mkdtempSync(join(tmpdir(), "factory-attestation-"));
    writeFileSync(join(dir, "bundle.jsonl"), `${bundles.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
    return { file: join(dir, "bundle.jsonl"), dispose: () => rmSync(dir, { recursive: true, force: true }) };
  } catch {
    return null;
  }
}

// The pin of release v<version> on this machine, before the launcher asks
// for it: { pin: false } when the release has none (404), { pulled: true }
// when the attested image was pulled, else { note } with one reason. A
// miss is not fatal: the launcher then builds the image itself.
export async function prefetchReleasedImage({ version, fetch = globalThis.fetch, run = runAsync }) {
  const released = await fetchReleasedWorkerImage(version, { fetch });
  if (released.status === 404) return { pin: false, pulled: false };
  if (released.error) return { pin: true, pulled: false, note: released.error };
  const unverified = await verifyAttestation({ subject: `oci://${released.reference}`, version, run, fetch });
  if (unverified) return { pin: true, pulled: false, note: `the worker image of release v${version} was not pulled: ${unverified}` };
  if ((await run("docker", ["pull", released.reference], { timeout: 15 * 60 * 1000 })).status !== 0) return { pin: true, pulled: false, note: `the worker image of release v${version} was not pulled: docker pull failed` };
  return { pin: true, pulled: true, reference: released.reference };
}

// upgrade.json of release v<version>, trusted only when its attestation
// verifies: HTTPS alone proves nothing. { manifest } or { error } with one
// plain reason. The file is written to a private temp directory for gh and
// removed again.
export async function fetchAttestedUpgrade(version, { fetch = globalThis.fetch, run = runAsync, timeoutMs = 10000 } = {}) {
  const fail = (reason) => ({ error: `The update cannot be verified: ${reason}.` });
  let text;
  try {
    const answer = await getFollowing(releaseAssetUrl(version, UPGRADE_ASSET), { fetch, timeoutMs });
    if (!answer.ok) return fail(`release v${version} has no readable ${UPGRADE_ASSET} (HTTP ${answer.status})`);
    text = await answer.text();
  } catch (error) {
    return fail(`could not read ${UPGRADE_ASSET} of release v${version} (${error.message})`);
  }
  if (text.length > UPGRADE_LIMITS.bytes) return fail(`${UPGRADE_ASSET} is too large`);
  const dir = mkdtempSync(join(tmpdir(), "factory-upgrade-"));
  try {
    const file = join(dir, UPGRADE_ASSET);
    writeFileSync(file, text);
    const unverified = await verifyAttestation({ subject: file, version, run, fetch });
    if (unverified) return fail(unverified);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  try {
    const manifest = readUpgradeManifest(text, { attested: true });
    if (manifest.version !== version) return fail(`${UPGRADE_ASSET} is for ${manifest.version}, not ${version}`);
    return { manifest };
  } catch (error) {
    if (error instanceof UpgradeError) return { error: error.message };
    throw error;
  }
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
