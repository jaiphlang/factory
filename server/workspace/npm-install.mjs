// A global npm install that updates itself. The factory downloads the
// package of the new release and keeps it only when its sha512 is the one the
// release's signed manifest names (signed-release.mjs, the same check as every
// other update path); only then does it ask the launcher to install it. The launcher moves the running
// package aside, installs the verified file, and puts the old one back when
// the new version is not healthy (update.mjs). See docs/updating.md.

import { execFileSync } from "node:child_process";
import { accessSync, constants, copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { getFollowing } from "./release-http.mjs";
import { fetchSignedRelease, sha512Hex } from "./signed-release.mjs";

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
  return sha512Hex(readFileSync(file));
}

// Where the running package waits while the new one is tried. npm ignores a
// name that starts with a dot.
export function asidePath(home) {
  return join(dirname(home), `.${basename(home)}-previous`);
}

// The package of release v<version>, saved in <stateDir>/updates and kept only
// when its sha512 is the one the signed manifest names: { file, sha512 } or
// { error } with one reason.
export async function fetchVerifiedPackage({ version, stateDir, fetch = globalThis.fetch, keys }) {
  const fail = (reason) => ({ error: `The package of ${version} cannot be verified: ${reason}.` });
  const signed = await fetchSignedRelease(version, { fetch, keys });
  if (signed.error) return { error: signed.error };
  const dir = join(stateDir, UPDATES_DIR);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, signed.manifest.npm.file);
  let bytes;
  try {
    const tarball = await getFollowing(`${REGISTRY}/@jaiph/factory/-/${signed.manifest.npm.file}`, { fetch, timeoutMs: 120000 });
    if (!tarball.ok) return fail(`npm returned HTTP ${tarball.status} for the package`);
    if (Number(tarball.headers?.get?.("content-length")) > MAX_PACKAGE_BYTES) return fail("the package is too large");
    bytes = Buffer.from(await tarball.arrayBuffer());
  } catch (error) {
    return fail(String(error?.message ?? error).split("\n")[0]);
  }
  if (bytes.length > MAX_PACKAGE_BYTES) return fail("the package is too large");
  const sha512 = sha512Hex(bytes);
  if (sha512 !== signed.manifest.npm.sha512) return fail("npm serves other bytes than the signed release names");
  writeFileSync(file, bytes);
  return { file, sha512 };
}

function runNpm(args) {
  execFileSync("npm", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10 * 60 * 1000 });
}

// Puts the package that was moved aside back in place.
export function putBack(home, aside) {
  rmSync(home, { recursive: true, force: true });
  renameSync(aside, home);
}

// The launcher's half: copies the file into a private directory, checks the
// copy is the one that was verified, moves the running package aside and
// installs the copy, so the bytes hashed are the bytes installed. Returns the
// aside path. On any failure the running package is back where it was, and
// it throws.
export function installPackage({ home, file, sha512, version, npm = runNpm }) {
  const prefix = npmPrefix(home);
  if (!prefix) throw new Error("this is not a global npm install");
  const own = mkdtempSync(join(tmpdir(), "factory-package-"));
  try {
    const copy = join(own, basename(file));
    copyFileSync(file, copy);
    if (sha512Of(copy) !== sha512) throw new Error("the package changed after it was verified");
    const aside = asidePath(home);
    rmSync(aside, { recursive: true, force: true });
    renameSync(home, aside);
    try {
      npm(["install", "--global", "--prefix", prefix, "--ignore-scripts", "--no-audit", "--no-fund", copy]);
      const installed = installedVersion(home);
      if (installed !== version) throw new Error(`npm installed ${installed}, not ${version}`);
    } catch (error) {
      putBack(home, aside);
      throw error;
    }
    return aside;
  } finally {
    rmSync(own, { recursive: true, force: true });
  }
}
