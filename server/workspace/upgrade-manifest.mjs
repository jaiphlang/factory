// upgrade.json for a release, written by the release workflow (bin/release
// upgrade) and attested with worker-image.json. The reader is
// core/upgrade.mjs; this file only builds what it reads. See docs/releases.md.
//
//   version           package.json's version
//   upgrades_from     UPGRADES_FROM: raise it when a release can no longer
//                     migrate an older factory
//   migrations        the numbered migrations added since the previous release
//   manual_steps      the items under "### Manual steps" in the version's
//                     CHANGELOG.md section
//   workflow_changes  one line per shipped file (flows, skills, scorers)
//                     changed since the previous release
//   breaking          true when that section has a "### Breaking" heading

import { execFileSync } from "node:child_process";

import { UPGRADE_LIMITS, readUpgradeManifest } from "../core/upgrade.mjs";
import { releaseNotes } from "./release.mjs";
import { SHIPPED } from "./repo.mjs";

export const UPGRADES_FROM = "0.1.0";
const MIGRATION = /^server\/migrations\/(\d{4}-[a-z0-9]+(?:-[a-z0-9]+)*)\.mjs$/;
const STATUS = { A: "added", M: "changed", D: "removed" };

const defaultGit = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function numbers(version) {
  return version.split(".").map(Number);
}

function newer(a, b) {
  const [x, y] = [numbers(a), numbers(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

// The newest release tag older than `version`, or null for the first release.
export function previousReleaseTag(tags, version) {
  let best = null;
  for (const tag of tags) {
    const match = /^v(\d+\.\d+\.\d+)$/.exec(tag);
    if (!match || !newer(version, match[1])) continue;
    if (!best || newer(match[1], best.slice(1))) best = tag;
  }
  return best;
}

// The items of one "### <heading>" subsection of the notes: "- " lines,
// with continuation lines joined. [] when the heading is absent.
function subsection(notes, heading) {
  const lines = notes.split("\n");
  const start = lines.findIndex((line) => line.trim().toLowerCase() === `### ${heading}`);
  if (start === -1) return null;
  const items = [];
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,3} /.test(line)) break;
    if (/^\s*[-*] /.test(line)) items.push(line.replace(/^\s*[-*] /, "").trim());
    else if (line.trim() && items.length) items[items.length - 1] += ` ${line.trim()}`;
  }
  return items;
}

// What the CHANGELOG section says a person has to do, and whether it breaks.
export function changelogUpgrade(changelog, version) {
  const notes = releaseNotes(changelog, version);
  const steps = subsection(notes, "manual steps") ?? [];
  const breaking = subsection(notes, "breaking");
  return { manual_steps: steps, breaking: breaking !== null && breaking.length > 0 };
}

// The workflow_changes lines from `git diff --name-status` output, at most
// the reader's limit: the last line says how many more there were.
export function workflowChanges(nameStatus) {
  const lines = [];
  for (const row of nameStatus.split("\n")) {
    const [status, path] = row.split("\t");
    if (!path || !SHIPPED.includes(path.split("/")[0])) continue;
    lines.push(`${path} ${STATUS[status[0]] ?? "changed"}`);
  }
  const max = UPGRADE_LIMITS.changes;
  if (lines.length <= max) return lines;
  return [...lines.slice(0, max - 1), `and ${lines.length - max + 1} more shipped files changed`];
}

// The migration ids in a list of paths, in order.
export function migrationIds(paths) {
  return paths.map((path) => MIGRATION.exec(path)?.[1]).filter(Boolean).sort();
}

// The manifest object, checked by the same reader the factory uses.
export function buildUpgradeManifest({ version, changelog, migrationsNow, migrationsBefore, nameStatus }) {
  const before = new Set(migrationsBefore);
  const { manual_steps, breaking } = changelogUpgrade(changelog, version);
  const manifest = {
    version,
    upgrades_from: UPGRADES_FROM,
    migrations: migrationsNow.filter((id) => !before.has(id)),
    manual_steps,
    workflow_changes: workflowChanges(nameStatus),
    breaking,
  };
  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  readUpgradeManifest(text, { attested: true });
  return text;
}

// upgrade.json for the checkout at `home`, against the previous release tag.
export function upgradeManifestFor({ home, version, changelog, git = defaultGit }) {
  const tags = git(home, ["tag", "--list", "v*"]).split("\n").filter(Boolean);
  const previous = previousReleaseTag(tags, version);
  const list = (ref) => git(home, ["ls-tree", "-r", "--name-only", ref, "--", "server/migrations"]).split("\n");
  return buildUpgradeManifest({
    version,
    changelog,
    migrationsNow: migrationIds(list("HEAD")),
    migrationsBefore: previous ? migrationIds(list(previous)) : [],
    nameStatus: previous ? git(home, ["diff", "--name-status", "--no-renames", previous, "HEAD", "--", ...SHIPPED]) : "",
  });
}
