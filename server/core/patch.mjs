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
  return parsePatch(text).files.sort((one, other) => other.bytes - one.bytes);
}

export function inspectPatch(text) {
  const parsed = parsePatch(text);
  return {
    paths: [...parsed.paths].filter((path) => path !== "/dev/null").sort(),
    insertions: parsed.insertions,
    deletions: parsed.deletions,
    lines: parsed.insertions + parsed.deletions,
    // Stable across a clean rebase: the same change has the same id.
    id: parsed.id,
    // Why the patch is not one git would write, or "". Such a patch is
    // refused: git am might apply text this reading did not count.
    malformed: parsed.malformed,
  };
}

const DIFF_HEADER = /^diff --git (?:"?a\/(.+?)"?) (?:"?b\/(.+?)"?)$/;
// The lines git writes between "diff --git" and the first hunk.
const FILE_HEADER = /^(index |--- |\+\+\+ |old mode |new mode |deleted file mode |new file mode |similarity index |dissimilarity index |rename from |rename to |copy from |copy to |Binary files )/;
// Of those, the ones that are the change itself, not where it applies.
const HASHED_HEADER = /^(new file mode|deleted file mode|rename from|rename to|old mode|new mode|Binary files)/;
const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;
const BINARY = /^((literal|delta) \d+|[A-Za-z][0-9A-Za-z!#$%&()*+;<=>?@^_`{|}~-]*)$/;
// What git writes after the "-- " that ends a mail: its version.
const VERSION = /^\d+\.\d+\S*( \([^()]*\))?$/;

// Reads a patch the way git am does, and fails closed: anything git would
// not write marks it malformed. The hunk counts say where a hunk ends, so
// a deleted "- " line ("-- ") inside one is a deletion, not the signature.
// Ids are those of the earlier reading for every patch it read in full;
// only a patch it cut short at such a line gets a new one.
function parsePatch(text) {
  const lines = String(text).split("\n");
  const paths = new Set();
  const files = [];
  const hash = createHash("sha256");
  let insertions = 0;
  let deletions = 0;
  // preamble: the mail before the first diff; header: a file's header;
  // hunk; after: right after a hunk; binary: a binary payload; gap: after a
  // blank line, where git looks for a new patch; trailer: the signature.
  let state = "preamble";
  let file = null;
  let oldLeft = 0;
  let newLeft = 0;
  let version = false;
  let malformed = "";
  // Where the current line starts, in bytes; a file's part ends where the
  // next file's or the signature starts.
  let at = 0;
  const close = (end) => {
    if (file) file.bytes = end - file.start;
  };
  const fail = (index, why) => {
    malformed = `line ${index + 1} ${why}: ${JSON.stringify(lines[index].slice(0, 80))}`;
  };

  for (let index = 0; index < lines.length && !malformed; index += 1) {
    const line = lines[index];
    if (index > 0) at += Buffer.byteLength(lines[index - 1]) + 1;
    if (state === "hunk") {
      // What follows the text's last newline is not a line.
      if (line === "" && index === lines.length - 1) break;
      if (line.startsWith("+")) {
        insertions += 1;
        newLeft -= 1;
      } else if (line.startsWith("-")) {
        deletions += 1;
        oldLeft -= 1;
      } else if (line.startsWith(" ") || line === "") {
        oldLeft -= 1;
        newLeft -= 1;
      } else if (!line.startsWith("\\")) {
        fail(index, "ends a hunk before its line counts");
        break;
      }
      if (oldLeft < 0 || newLeft < 0) {
        fail(index, "goes past its hunk's line counts");
        break;
      }
      hash.update(`${line.replace(/\s+$/, "")}\n`);
      if (oldLeft === 0 && newLeft === 0) state = "after";
      continue;
    }
    if (state === "trailer") {
      if (line === "") continue;
      if (!version && VERSION.test(line)) {
        version = true;
        continue;
      }
      fail(index, "follows the signature");
      break;
    }
    if (line.startsWith("diff ")) {
      const header = DIFF_HEADER.exec(line);
      if (!header) {
        fail(index, "is a diff header git does not write");
        break;
      }
      paths.add(unquote(header[1]));
      paths.add(unquote(header[2]));
      hash.update(`diff ${header[1]} ${header[2]}\n`);
      close(at);
      file = { path: unquote(header[1]), start: at, bytes: 0 };
      files.push(file);
      state = "header";
      continue;
    }
    if (state === "preamble") {
      if ((index > 0 && line.startsWith("From ")) || /^(--- |\+\+\+ |@@|Index: )/.test(line)) {
        fail(index, "comes before the first diff header");
        break;
      }
      continue;
    }
    if (line === "-- ") {
      close(at);
      state = "trailer";
      continue;
    }
    // A binary payload runs from "GIT binary patch" to the next file or the
    // signature: "literal"/"delta" size lines, base85 data and blank lines.
    // Base85 has no space, so a data line can never look like a header or
    // "-- ". The bytes are hashed, so a replay with other bytes gets a new
    // id; a delta against a changed old blob does too, which sends the
    // issue back to review. Binary lines are not counted as changed lines.
    if (line === "") {
      if (state === "binary") hash.update("\n");
      else state = "gap";
      continue;
    }
    if (state === "binary" && BINARY.test(line)) {
      hash.update(`${line}\n`);
      continue;
    }
    if (line.startsWith("@@") && (state === "header" || state === "after")) {
      const counts = HUNK.exec(line);
      if (!counts) {
        fail(index, "is a hunk header git does not write");
        break;
      }
      oldLeft = counts[1] === undefined ? 1 : Number(counts[1]);
      newLeft = counts[2] === undefined ? 1 : Number(counts[2]);
      state = oldLeft === 0 && newLeft === 0 ? "after" : "hunk";
      // Line numbers move when a patch is replayed on a newer base; the
      // change itself does not.
      hash.update("@@\n");
      continue;
    }
    if (state === "after" && line.startsWith("\\")) {
      hash.update(`${line.replace(/\s+$/, "")}\n`);
      continue;
    }
    if (state === "header" && line === "GIT binary patch") {
      hash.update(`${line}\n`);
      state = "binary";
      continue;
    }
    if (state === "header" && FILE_HEADER.test(line)) {
      if (HASHED_HEADER.test(line)) hash.update(`${line}\n`);
      continue;
    }
    fail(index, "is not part of any file's change");
  }
  if (!malformed && state === "hunk") malformed = "the patch ends inside a hunk";
  if (state !== "trailer") close(Buffer.byteLength(String(text)));

  return { paths, files: files.map(({ path, bytes }) => ({ path, bytes })), insertions, deletions, id: hash.digest("hex").slice(0, 32), malformed };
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
