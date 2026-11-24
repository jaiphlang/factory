// Reads a git patch as data. Everything the control plane decides about a
// patch (which paths it touches, how big it is, whether it is the same change
// a human approved) is computed here from the patch text itself, never taken
// from what an agent reported.

import { createHash } from "node:crypto";

// Every protected-path test compares folded paths: Unicode-normalised, then
// lowercased. On a case-insensitive filesystem `.JAIPH/x` is `.jaiph/x`, so
// it is treated as such everywhere (on a case-sensitive one this may refuse
// a harmless distinct directory, deliberately).
export function foldPath(path) {
  return String(path).normalize("NFKC").toLowerCase();
}

function under(path, prefix) {
  const folded = foldPath(path);
  const dir = foldPath(prefix);
  return folded === dir || folded.startsWith(`${dir}/`);
}

const SENSITIVE = [
  [/^\.jaiph\//i, "the factory's own workflows"],
  [/^\.github\//i, "CI configuration"],
  [/^\.gitlab-ci\.yml$/i, "CI configuration"],
  [/^\.circleci\//i, "CI configuration"],
  [/(^|\/)Dockerfile[^/]*$/i, "a container build file"],
  [/(^|\/)docker-compose[^/]*\.ya?ml$/i, "a container build file"],
  [/(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml)$/i, "a dependency manifest or lockfile"],
  [/(^|\/)(Cargo\.(toml|lock)|go\.(mod|sum)|pyproject\.toml|poetry\.lock|Pipfile(\.lock)?|requirements[^/]*\.txt|Gemfile(\.lock)?)$/i, "a dependency manifest or lockfile"],
  [/(^|\/)\.env[^/]*$/i, "an environment file"],
  [/(^|\/)\.npmrc$/i, "package registry configuration"],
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
  // Lines the current hunk header still promises. A deleted "- " line looks
  // like the format-patch signature "-- ", so it is only the signature once
  // both are used up.
  let oldLeft = 0;
  let newLeft = 0;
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
      const counts = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
      oldLeft = counts ? Number(counts[1] ?? 1) : 0;
      newLeft = counts ? Number(counts[2] ?? 1) : 0;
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
    // Inside a hunk the same text is a deleted "- " line. Only patches with
    // such a line change id: they used to be cut short and mis-hashed.
    if (line === "-- " && oldLeft === 0 && newLeft === 0) {
      inDiff = false;
      continue;
    }
    if (line.startsWith("+")) {
      insertions += 1;
      newLeft = Math.max(0, newLeft - 1);
    } else if (line.startsWith("-")) {
      deletions += 1;
      oldLeft = Math.max(0, oldLeft - 1);
    } else if (line.startsWith(" ")) {
      oldLeft = Math.max(0, oldLeft - 1);
      newLeft = Math.max(0, newLeft - 1);
    } else if (!line.startsWith("\\")) {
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
  return paths.filter((path) => under(path, ".jaiph"));
}

// Paths in the workflows directory `flowsRel` (the factory's served
// workflows, wherever the "flows" setting puts them).
export function workflowPaths(paths, flowsRel) {
  return paths.filter((path) => foldPath(path).startsWith(`${foldPath(flowsRel)}/`));
}

// Paths a workflow edit may not touch: anything outside .jaiph and the
// workflows directory, plus the run journal and the ledger. The allowed
// directories must match exactly; the runtime ones match in any case.
export function forbiddenForFlows(paths, flowsRel = ".jaiph/factory/flows") {
  return paths.filter((path) =>
    (!path.startsWith(".jaiph/") && !path.startsWith(`${flowsRel}/`)) ||
    [".jaiph/runs", ".jaiph/tmp", ".jaiph/factory/state"].some((dir) => under(path, dir)));
}

// Reasons a patch may not be merged without a human, based on its paths.
export function sensitivePaths(paths, extraPrefixes = []) {
  const hits = [];
  for (const path of paths) {
    const folded = foldPath(path);
    const builtin = SENSITIVE.find(([pattern]) => pattern.test(folded));
    if (builtin) hits.push(`${path} (${builtin[1]})`);
    else if (extraPrefixes.some((prefix) => prefix && folded.startsWith(foldPath(prefix)))) hits.push(`${path} (listed in policy.sensitive_paths)`);
  }
  return hits;
}
