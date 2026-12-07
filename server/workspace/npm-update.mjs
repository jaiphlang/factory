// The npm half of the release check. A GET of the public registry document,
// and an instruction for an npm install. A git checkout is never moved and
// is not given that command. update_check: false sends nothing.
// See docs/updating.md and docs/configuration.md.

import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { sep } from "node:path";

import { allowsAutoUpdate, refuseUpgradeFrom } from "../core/upgrade.mjs";

// The npm package. Its command is still `jaiph-factory` (package.json "bin").
export const PACKAGE = "@jaiph/factory";
export const REGISTRY_URL = "https://registry.npmjs.org/@jaiph%2ffactory";

const VERSION = /^(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})(?:-([0-9A-Za-z.-]+))?$/;

function defaultGit(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function parseVersion(value) {
  if (typeof value !== "string") return null;
  const match = VERSION.exec(value);
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), pre: match[4] ?? null, text: value };
}

function comparePre(left, right) {
  const a = left.split(".");
  const b = right.split(".");
  const count = Math.max(a.length, b.length);
  for (let i = 0; i < count; i++) {
    if (a[i] === undefined) return -1;
    if (b[i] === undefined) return 1;
    const aNum = /^[0-9]+$/.test(a[i]);
    const bNum = /^[0-9]+$/.test(b[i]);
    if (aNum && bNum) {
      const diff = Number(a[i]) - Number(b[i]);
      if (diff !== 0) return diff;
    } else if (aNum !== bNum) return aNum ? -1 : 1;
    else if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

function compareVersions(left, right) {
  if (left.major !== right.major) return left.major - right.major;
  if (left.minor !== right.minor) return left.minor - right.minor;
  if (left.patch !== right.patch) return left.patch - right.patch;
  if (left.pre === right.pre) return 0;
  if (left.pre === null) return 1;
  if (right.pre === null) return -1;
  return comparePre(left.pre, right.pre);
}

// Only a boolean false switches the check off. Anything else, including a
// missing key, leaves it on. The factory.json value is that boolean.
export function updateCheckEnabled(behaviour) {
  if (!behaviour || typeof behaviour !== "object" || Array.isArray(behaviour)) return true;
  return behaviour.update_check !== false;
}

function workTreeTop(root, git, realpath) {
  try {
    const printed = git(root, ["rev-parse", "--show-toplevel"]);
    if (!printed) return null;
    try {
      return realpath(printed);
    } catch {
      return printed;
    }
  } catch {
    return null;
  }
}

// git: this directory is the work tree top, including a checkout linked under
// node_modules, or it lies elsewhere in a work tree and is not this package.
// npm: node_modules/@jaiph/factory, the package's directory, when
// that directory is not the work tree top. An unrelated repository does not
// count, including a gitignored path. Anything else is other. Nothing is
// inferred from a name alone.
export function detectInstall(home, { git = defaultGit, realpath = realpathSync } = {}) {
  if (typeof home !== "string" || home === "") return "other";
  let root = home;
  try {
    root = realpath(home);
  } catch {
    // Use the path as given when it cannot be resolved.
  }
  const top = workTreeTop(root, git, realpath);
  if (top === root) return "git";
  const parts = root.split(sep);
  if (parts.at(-1) === "factory" && parts.at(-2) === "@jaiph" && parts.at(-3) === "node_modules") return "npm";
  if (top !== null) return "git";
  return "other";
}

export function registryHeaders(version) {
  const parsed = parseVersion(version);
  return { accept: "application/json", "user-agent": parsed ? `jaiph-factory/${parsed.text}` : "jaiph-factory" };
}

// The registry version an install should hear about, or null. A stable
// install hears dist-tags.latest only. A prerelease also hears dist-tags.next.
// A version that is not newer, or not a release number, is ignored.
export function registryVersion(packument, current) {
  const tags = packument?.["dist-tags"];
  const installed = parseVersion(current);
  if (!tags || typeof tags !== "object" || !installed) return null;
  const candidates = [];
  if (installed.pre && typeof tags.next === "string") candidates.push(tags.next);
  if (typeof tags.latest === "string") candidates.push(tags.latest);
  let best = null;
  for (const version of candidates) {
    const parsed = parseVersion(version);
    if (!parsed || compareVersions(parsed, installed) <= 0) continue;
    if (!installed.pre && parsed.pre) continue;
    if (!best || compareVersions(parsed, best) > 0) best = parsed;
  }
  return best?.text ?? null;
}

const none = (extra = {}) => ({ instruction: null, moved: false, ...extra });

export function offeredVersion(current, available) {
  const installed = parseVersion(current);
  const next = parseVersion(available);
  if (!installed || !next || compareVersions(next, installed) <= 0) return null;
  if (!installed.pre && next.pre) return null;
  return next.text;
}

// The command an npm install is shown, or null. moved is always false: this
// path never checks out a tag and never writes pending-update.json. A git
// checkout or any other install gets no command. When the caller has a
// manifest this reader returned, a factory older than upgrades_from gets the
// refusal instead of the command. allowsAutoUpdate does not hide the command:
// the command is what a person runs, and this path runs nothing.
export function npmUpdate({ install, current, available, manifest = null } = {}) {
  if (install !== "npm") return none();
  const version = offeredVersion(current, available);
  if (!version) return none();
  if (manifest != null) {
    try {
      const automatic = allowsAutoUpdate(manifest);
      if (!parseVersion(current)?.pre) {
        const refused = refuseUpgradeFrom(manifest, current);
        if (refused) return none({ reason: refused, automatic: false });
      }
      return { instruction: `npm install -g ${PACKAGE}@${version}`, moved: false, automatic };
    } catch {
      return none({ reason: "This release's upgrade.json cannot be used, so the update is refused.", automatic: false });
    }
  }
  return { instruction: `npm install -g ${PACKAGE}@${version}`, moved: false, automatic: false };
}

function disabled(options) {
  if (options.updateCheck === false) return true;
  if (options.behaviour?.update_check === false) return true;
  return false;
}

// GET the registry when the check is on, then decide. Failures set `note`
// and leave the install where it is. The caller logs `note`; nothing is shown
// as an error. No header but Accept and User-Agent, and the User-Agent is
// jaiph-factory/<version> or jaiph-factory.
export async function checkNpmRelease(options = {}) {
  if (disabled(options)) return none({ requested: false });
  const { fetch = globalThis.fetch, timeoutMs = 10000, current } = options;
  const install = options.install ?? detectInstall(options.home);
  let available = null;
  let note = "";
  try {
    const response = await fetch(REGISTRY_URL, {
      method: "GET",
      redirect: "manual",
      headers: registryHeaders(current),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) note = `the npm registry returned HTTP ${response.status}`;
    else available = registryVersion(await response.json(), current);
  } catch (error) {
    note = `could not read the npm registry: ${String(error?.message ?? error).split("\n")[0]}`;
  }
  const decision = npmUpdate({ install, current, available, manifest: options.manifest ?? null });
  return { ...decision, requested: true, ...(note ? { note } : {}) };
}
