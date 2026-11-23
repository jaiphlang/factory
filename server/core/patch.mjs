// Reads a git patch as data. Everything the control plane decides about a
// patch (which paths it touches, how big it is, whether it is the same change
// a human approved) is computed here from the patch text itself, never taken
// from what an agent reported.

import { createHash } from "node:crypto";

const SENSITIVE = [
  [/^\.jaiph\//, "the factory's own workflows"],
  [/^\.github\//, "CI configuration"],
  [/^\.gitlab-ci\.yml$/, "CI configuration"],
  [/^\.circleci\//, "CI configuration"],
  [/(^|\/)Dockerfile[^/]*$/, "a container build file"],
  [/(^|\/)docker-compose[^/]*\.ya?ml$/, "a container build file"],
  [/(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml)$/, "a dependency manifest or lockfile"],
  [/(^|\/)(Cargo\.(toml|lock)|go\.(mod|sum)|pyproject\.toml|poetry\.lock|Pipfile(\.lock)?|requirements[^/]*\.txt|Gemfile(\.lock)?)$/, "a dependency manifest or lockfile"],
  [/(^|\/)\.env[^/]*$/, "an environment file"],
  [/(^|\/)\.npmrc$/, "package registry configuration"],
];

function unquote(path) {
  return path.startsWith('"') && path.endsWith('"') ? path.slice(1, -1) : path;
}

// A patch over SHOW_LIMIT bytes is too large to show and review on the
// page by default: it is kept, flagged, and never merged without a human.
// One over MAX_BYTES is refused.
export const PATCH_SHOW_LIMIT = 2_000_000;
export const PATCH_MAX_BYTES = 64_000_000;

// The size of each file's part of a patch, largest first: [{ path, bytes }].
export function patchFileSizes(text) {
  const parts = text.split(/^(?=diff --git )/m).filter((part) => part.startsWith("diff --git "));
  return parts.map((part) => {
    const match = /^diff --git a\/(.+?) b\//.exec(part);
    return { path: match ? unquote(match[1]) : "?", bytes: Buffer.byteLength(part) };
  }).sort((one, other) => other.bytes - one.bytes);
}

export function inspectPatch(text) {
  const paths = new Set();
  let insertions = 0;
  let deletions = 0;
  let inDiff = false;
  let inHunk = false;
  let inBinary = false;
  const hash = createHash("sha256");

  for (const line of String(text).split("\n")) {
    const header = /^diff --git (?:"?a\/(.+?)"?) (?:"?b\/(.+?)"?)$/.exec(line);
    if (header) {
      inDiff = true;
      inHunk = false;
      inBinary = false;
      paths.add(unquote(header[1]));
      paths.add(unquote(header[2]));
      hash.update(`diff ${header[1]} ${header[2]}\n`);
      continue;
    }
    if (!inDiff) continue;
    // A binary payload runs from "GIT binary patch" to the next file or the
    // signature: "literal"/"delta" size lines, base85 data and blank lines.
    // Base85 has no space, so a data line can never look like a header or
    // "-- ". The bytes are hashed, so a replay with other bytes gets a new
    // id; a delta against a changed old blob does too, which sends the
    // issue back to review. Binary lines are not counted as changed lines.
    if (inBinary) {
      if (line === "-- ") inDiff = false;
      else hash.update(`${line.replace(/\s+$/, "")}\n`);
      continue;
    }
    if (line.startsWith("@@")) {
      inHunk = true;
      // Line numbers move when a patch is replayed on a newer base; the
      // change itself does not.
      hash.update("@@\n");
      continue;
    }
    if (!inHunk) {
      if (/^(new file mode|deleted file mode|rename from|rename to|old mode|new mode|Binary files|GIT binary patch)/.test(line)) {
        hash.update(`${line}\n`);
        if (line === "GIT binary patch") inBinary = true;
      }
      continue;
    }
    // `git format-patch` ends the mail with "-- " and a version line.
    if (line === "-- ") {
      inDiff = false;
      continue;
    }
    if (line.startsWith("+")) insertions += 1;
    else if (line.startsWith("-")) deletions += 1;
    else if (!line.startsWith(" ") && !line.startsWith("\\")) {
      inHunk = false;
      continue;
    }
    hash.update(`${line.replace(/\s+$/, "")}\n`);
  }

  return {
    paths: [...paths].filter((path) => path !== "/dev/null").sort(),
    insertions,
    deletions,
    lines: insertions + deletions,
    // Stable across a clean rebase: the same change has the same id.
    id: hash.digest("hex").slice(0, 32),
  };
}

// Paths the patch of an ordinary issue may not touch at all: the factory's own files.
export function forbiddenForChange(paths) {
  return paths.filter((path) => path === ".jaiph" || path.startsWith(".jaiph/"));
}

// Paths in the workflows directory `flowsRel` (the factory's served
// workflows, wherever the "flows" setting puts them).
export function workflowPaths(paths, flowsRel) {
  return paths.filter((path) => path.startsWith(`${flowsRel}/`));
}

// Paths a workflow edit may not touch: anything outside .jaiph and the
// workflows directory, plus the run journal and the ledger.
export function forbiddenForFlows(paths, flowsRel = ".jaiph/factory/flows") {
  return paths.filter((path) =>
    (!path.startsWith(".jaiph/") && !path.startsWith(`${flowsRel}/`)) ||
    path.startsWith(".jaiph/runs/") ||
    path.startsWith(".jaiph/tmp/") ||
    path.startsWith(".jaiph/factory/state/"));
}

// Reasons a patch may not be merged without a human, based on its paths.
export function sensitivePaths(paths, extraPrefixes = []) {
  const hits = [];
  for (const path of paths) {
    const builtin = SENSITIVE.find(([pattern]) => pattern.test(path));
    if (builtin) hits.push(`${path} (${builtin[1]})`);
    else if (extraPrefixes.some((prefix) => prefix && path.startsWith(prefix))) hits.push(`${path} (listed in policy.sensitive_paths)`);
  }
  return hits;
}
