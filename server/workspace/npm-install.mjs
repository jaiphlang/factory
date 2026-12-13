// A global npm install that updates itself. The factory downloads the
// package of the new release and verifies its npm provenance with the same
// verifier as the worker image (signed by release.yml at that tag); only then
// does it ask the launcher to install it. The launcher moves the running
// package aside, installs the verified file, and puts the old one back when
// the new version is not healthy (update.mjs). See docs/updating.md.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { getFollowing, runAsync, verifyAttestation } from "./release.mjs";

const REGISTRY = "https://registry.npmjs.org";
const MAX_PACKAGE_BYTES = 50 * 1024 * 1024;
export const UPDATES_DIR = "updates";

// The --prefix of a global install (<prefix>/lib/node_modules/@jaiph/factory),
// or null when the package is not laid out that way.
export function npmPrefix(home) {
  const scope = dirname(home);
  const modules = dirname(scope);
  const lib = dirname(modules);
  if (basename(home) !== "factory" || basename(scope) !== "@jaiph" || basename(modules) !== "node_modules" || basename(lib) !== "lib") return null;
  return dirname(lib);
}

// Why this npm install cannot update itself, or null when it can: it must be
// global, and the user running it must be able to write where npm installs it.
export function npmUpdateBlocker(home) {
  const prefix = npmPrefix(home);
  if (!prefix) return "This install came from npm but is not a global install, so update it with npm.";
  try {
    for (const dir of [dirname(home), join(prefix, "bin")]) accessSync(dir, constants.W_OK);
  } catch {
    return `This install is in ${prefix}, which the factory's user cannot write, so update it with npm, or reinstall it in a folder that user owns (see docs/updating.md).`;
  }
  return null;
}

export function installedVersion(home) {
  return JSON.parse(readFileSync(join(home, "package.json"), "utf8")).version;
}

export function sha512Of(file) {
  return createHash("sha512").update(readFileSync(file)).digest("hex");
}

// Where the running package waits while the new one is tried. npm ignores a
// name that starts with a dot.
export function asidePath(home) {
  return join(dirname(home), `.${basename(home)}-previous`);
}

// The package of release v<version>, saved in <stateDir>/updates and kept only
// when its provenance verifies: { file, sha512 } or { error } with one reason.
export async function fetchVerifiedPackage({ version, stateDir, fetch = globalThis.fetch, run = runAsync }) {
  const fail = (reason) => ({ error: `The package of ${version} cannot be verified: ${reason}.` });
  const dir = join(stateDir, UPDATES_DIR);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `factory-${version}.tgz`);
  const bundle = join(dir, "provenance.jsonl");
  try {
    const tarball = await getFollowing(`${REGISTRY}/@jaiph/factory/-/factory-${version}.tgz`, { fetch, timeoutMs: 120000 });
    if (!tarball.ok) return fail(`npm returned HTTP ${tarball.status} for the package`);
    const bytes = Buffer.from(await tarball.arrayBuffer());
    if (bytes.length > MAX_PACKAGE_BYTES) return fail("the package is too large");
    writeFileSync(file, bytes);
    const answer = await getFollowing(`${REGISTRY}/-/npm/v1/attestations/@jaiph%2ffactory@${version}`, { fetch });
    if (!answer.ok) return fail(`npm has no provenance for it (HTTP ${answer.status})`);
    const found = (await answer.json())?.attestations?.find((entry) => String(entry?.predicateType).startsWith("https://slsa.dev/provenance/"));
    if (!found?.bundle) return fail("npm has no provenance for it");
    writeFileSync(bundle, `${JSON.stringify(found.bundle)}\n`);
  } catch (error) {
    return fail(String(error?.message ?? error).split("\n")[0]);
  }
  const unverified = await verifyAttestation({ subject: file, version, run, bundle, digestAlg: "sha512" });
  rmSync(bundle, { force: true });
  if (unverified) {
    rmSync(dir, { recursive: true, force: true });
    return fail(unverified);
  }
  return { file, sha512: sha512Of(file) };
}

function runNpm(args) {
  execFileSync("npm", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10 * 60 * 1000 });
}

// Puts the package that was moved aside back in place.
export function putBack(home, aside) {
  rmSync(home, { recursive: true, force: true });
  renameSync(aside, home);
}

// The launcher's half: checks the file is the one that was verified, moves
// the running package aside and installs the file. Returns the aside path.
// On any failure the running package is back where it was, and it throws.
export function installPackage({ home, file, sha512, version, npm = runNpm }) {
  const prefix = npmPrefix(home);
  if (!prefix) throw new Error("this is not a global npm install");
  if (sha512Of(file) !== sha512) throw new Error("the package changed after it was verified");
  const aside = asidePath(home);
  rmSync(aside, { recursive: true, force: true });
  renameSync(home, aside);
  try {
    npm(["install", "--global", "--prefix", prefix, "--ignore-scripts", "--no-audit", "--no-fund", file]);
    const installed = installedVersion(home);
    if (installed !== version) throw new Error(`npm installed ${installed}, not ${version}`);
  } catch (error) {
    putBack(home, aside);
    throw error;
  }
  return aside;
}
