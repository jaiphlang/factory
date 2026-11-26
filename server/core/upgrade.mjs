// The release manifest, upgrade.json. The release pipeline writes it, the
// update banner shows its summary, and an automatic patch update calls
// allowsAutoUpdate. A missing, malformed or unattested manifest fails
// closed. Provenance stays with the caller: pass attested: true only after
// that check has passed. This module reads text; it does not open a path.
// See docs/updating.md.

export const UPGRADE_FIELDS = Object.freeze([
  "version", "upgrades_from", "migrations", "manual_steps", "workflow_changes", "breaking",
]);

export const UPGRADE_LIMITS = Object.freeze({
  bytes: 65_536,
  migrations: 50,
  steps: 20,
  changes: 20,
  text: 200,
  id: 64,
});

const VERSION = /^(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})$/;
const MIGRATION = /^[0-9]{4}-[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const MARKUP = /<[a-z!/?]|&#?\w+;/i;
const CONTROL = /[\u0000-\u001f\u007f]/;
// Only the object readUpgradeManifest returned. A copy, even a faithful
// one, is not in here, so a caller cannot flip breaking and keep the trust.
const accepted = new WeakSet();

export class UpgradeError extends Error {
  constructor(message) {
    super(message);
    this.name = "UpgradeError";
  }
}

const fail = (message) => {
  throw new UpgradeError(message);
};

function parseVersion(value) {
  if (typeof value !== "string" || !VERSION.test(value)) return null;
  const [major, minor, patch] = value.split(".").map(Number);
  return { major, minor, patch };
}

function compareVersions(left, right) {
  if (left.major !== right.major) return left.major - right.major;
  if (left.minor !== right.minor) return left.minor - right.minor;
  return left.patch - right.patch;
}

function shownKey(key) {
  if (typeof key !== "string" || key.length > 40 || CONTROL.test(key)) return null;
  return key;
}

// Top-level keys in source order. JSON.parse keeps the last copy of a
// repeated key, which could hide breaking: true, so a repeat is refused
// before the parsed object is trusted. A key that uses an escape is refused
// too: the scan would not see the same name the parser does.
function topLevelKeys(text) {
  const keys = [];
  const seen = new Set();
  let depth = 0;
  let inString = false;
  let escape = false;
  let wantKey = false;
  let readingKey = false;
  let key = "";
  for (const c of text) {
    if (inString) {
      if (escape) {
        escape = false;
        if (readingKey) fail("upgrade.json keys cannot use escapes, so the update is refused.");
        continue;
      }
      if (c === "\\") {
        escape = true;
        continue;
      }
      if (c === "\"") {
        inString = false;
        if (readingKey) {
          if (seen.has(key)) {
            const name = shownKey(key);
            fail(name
              ? `upgrade.json repeats the key ${name}, so the update is refused.`
              : "upgrade.json repeats a key, so the update is refused.");
          }
          seen.add(key);
          keys.push(key);
          readingKey = false;
          key = "";
        }
        continue;
      }
      if (readingKey) key += c;
      continue;
    }
    if (c === "\"") {
      inString = true;
      if (wantKey && depth === 1) {
        readingKey = true;
        wantKey = false;
      }
      continue;
    }
    if (c === "{" || c === "[") {
      depth += 1;
      if (c === "{" && depth === 1) wantKey = true;
      continue;
    }
    if (c === "}" || c === "]") {
      depth -= 1;
      wantKey = false;
      continue;
    }
    if (c === "," && depth === 1) wantKey = true;
    else if (c === ":") wantKey = false;
  }
  return keys;
}

function checkVersion(value, field) {
  if (!parseVersion(value)) fail(`upgrade.json ${field} must be a release number like 0.2.1.`);
  return value;
}

function checkLines(value, one, many, limit) {
  if (!Array.isArray(value)) fail(`upgrade.json ${many} must be a list.`);
  if (value.length > limit) fail(`upgrade.json lists more than ${limit} ${many}.`);
  const lines = [];
  const seen = new Set();
  value.forEach((item, index) => {
    const where = `${one} ${index + 1}`;
    if (typeof item !== "string") fail(`upgrade.json ${where} must be text.`);
    const text = item.trim();
    if (!text) fail(`upgrade.json ${where} is empty.`);
    if (text.length > UPGRADE_LIMITS.text) fail(`upgrade.json ${where} is longer than ${UPGRADE_LIMITS.text} characters.`);
    if (CONTROL.test(text)) fail(`upgrade.json ${where} must be one line.`);
    if (MARKUP.test(text)) fail(`upgrade.json ${where} looks like markup.`);
    if (seen.has(text)) fail(`upgrade.json repeats a ${one}.`);
    seen.add(text);
    lines.push(text);
  });
  return lines;
}

function checkMigrations(value) {
  if (!Array.isArray(value)) fail("upgrade.json migrations must be a list.");
  if (value.length > UPGRADE_LIMITS.migrations) fail(`upgrade.json lists more than ${UPGRADE_LIMITS.migrations} migrations.`);
  const ids = [];
  let previous = -1;
  value.forEach((item, index) => {
    const where = `migration ${index + 1}`;
    if (typeof item !== "string" || item !== item.trim() || item.length > UPGRADE_LIMITS.id || !MIGRATION.test(item)) {
      fail(`upgrade.json ${where} must look like 0001-ledger.`);
    }
    const number = Number(item.slice(0, 4));
    if (number <= previous) fail(`upgrade.json lists ${item} after ${ids.at(-1)}.`);
    previous = number;
    ids.push(item);
  });
  return ids;
}

function seal(manifest) {
  const frozen = Object.freeze({
    version: manifest.version,
    upgrades_from: manifest.upgrades_from,
    migrations: Object.freeze(manifest.migrations),
    manual_steps: Object.freeze(manifest.manual_steps),
    workflow_changes: Object.freeze(manifest.workflow_changes),
    breaking: manifest.breaking,
  });
  accepted.add(frozen);
  return frozen;
}

function isManifest(manifest) {
  return Boolean(manifest) && accepted.has(manifest);
}

function assertManifest(manifest) {
  if (!isManifest(manifest)) fail("This release manifest cannot be used, so the update is refused.");
}

// text is the file's contents. Missing, blank, too big, not attested, or
// not the schema above throws UpgradeError. attested must be exactly true.
export function readUpgradeManifest(text, options = {}) {
  if (text == null || (typeof text === "string" && text.trim() === "")) {
    fail("This release has no upgrade.json, so the update is refused.");
  }
  if (typeof text !== "string") fail("upgrade.json must be text, so the update is refused.");
  if (Buffer.byteLength(text) > UPGRADE_LIMITS.bytes) {
    fail("This release's upgrade.json is larger than 64 KB, so the update is refused.");
  }
  if (options?.attested !== true) fail("This release's upgrade.json is not attested, so the update is refused.");

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    fail("This release's upgrade.json is not JSON, so the update is refused.");
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    fail("This release's upgrade.json must be an object, so the update is refused.");
  }

  const keys = topLevelKeys(text);
  const unknown = keys.filter((key) => !UPGRADE_FIELDS.includes(key));
  if (unknown.length) {
    const names = unknown.map(shownKey);
    const label = names.length === 1 ? "an unknown key" : "unknown keys";
    fail(names.every(Boolean)
      ? `upgrade.json has ${label}: ${names.join(", ")}.`
      : "upgrade.json has a key this release does not use, so the update is refused.");
  }
  const missing = UPGRADE_FIELDS.filter((key) => !keys.includes(key));
  if (missing.length) fail(`upgrade.json is missing ${missing.join(", ")}.`);
  const own = Object.keys(data);
  if (own.length !== keys.length || own.some((key, index) => key !== keys[index])) {
    fail("upgrade.json could not be read, so the update is refused.");
  }

  const version = checkVersion(data.version, "version");
  const upgradesFrom = checkVersion(data.upgrades_from, "upgrades_from");
  if (compareVersions(parseVersion(upgradesFrom), parseVersion(version)) > 0) {
    fail("upgrade.json upgrades_from is newer than its version.");
  }
  if (typeof data.breaking !== "boolean") fail("upgrade.json breaking must be true or false.");

  return seal({
    version,
    upgrades_from: upgradesFrom,
    migrations: checkMigrations(data.migrations),
    manual_steps: checkLines(data.manual_steps, "manual step", "manual steps", UPGRADE_LIMITS.steps),
    workflow_changes: checkLines(data.workflow_changes, "workflow change", "workflow changes", UPGRADE_LIMITS.changes),
    breaking: data.breaking,
  });
}

// True only for a manifest this reader returned, with no manual steps, no
// workflow changes and breaking false. Anything else is false.
export function allowsAutoUpdate(manifest) {
  if (!isManifest(manifest)) return false;
  return manifest.manual_steps.length === 0 && manifest.workflow_changes.length === 0 && manifest.breaking === false;
}

function joinList(parts) {
  if (parts.length === 1) return parts[0];
  return `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

function waitSentence(manifest) {
  const needs = [];
  if (manifest.manual_steps.length === 1) needs.push("a manual step");
  else if (manifest.manual_steps.length > 1) needs.push(`${manifest.manual_steps.length} manual steps`);
  if (manifest.workflow_changes.length === 1) needs.push("a workflow change");
  else if (manifest.workflow_changes.length > 1) needs.push(`${manifest.workflow_changes.length} workflow changes`);
  if (needs.length && manifest.breaking) return `It needs ${joinList(needs)} and is a breaking change, so an automatic update waits for you.`;
  if (manifest.breaking) return "It is a breaking change, so an automatic update waits for you.";
  return `It needs ${joinList(needs)}, so an automatic update waits for you.`;
}

// The two sentences the update banner shows before Update.
export function upgradeSummary(manifest) {
  assertManifest(manifest);
  const head = `${manifest.version} upgrades from ${manifest.upgrades_from}.`;
  if (allowsAutoUpdate(manifest)) return `${head} An automatic update is allowed.`;
  return `${head} ${waitSentence(manifest)}`;
}

// A sentence when currentVersion is older than upgrades_from, or cannot be
// read. Null when this release can update that factory. The same check
// applies to a person's Update and to an automatic one. A manifest that
// this reader did not return throws.
export function refuseUpgradeFrom(manifest, currentVersion) {
  assertManifest(manifest);
  const current = parseVersion(currentVersion);
  if (!current) return "This factory's version cannot be read, so the update is refused.";
  if (compareVersions(current, parseVersion(manifest.upgrades_from)) < 0) {
    return `This factory is ${currentVersion}, which is older than ${manifest.upgrades_from}, the oldest version this release upgrades. Update to ${manifest.upgrades_from} or newer first.`;
  }
  return null;
}
