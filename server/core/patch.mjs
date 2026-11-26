// Reads a git patch as data. Everything the control plane decides about a
// patch (which paths it touches, how big it is, whether it is the same change
// a human approved) is computed here from the patch text itself, never taken
// from what an agent reported.

import { createHash } from "node:crypto";

export { checkCited, keyChangesFrom, readCited, recheckKeyChanges, takeKeyChanges } from "./key-changes.mjs";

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

const ESCAPES = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, "\\": 92, '"': 34 };

// A path as git apply reads it from a patch line, without `prefix` ("a/",
// "b/" or none), or null when git would not write it so. A quoted path is
// C-style unquoted ("\056jaiph" is ".jaiph"); one with an empty, "." or
// ".." part could name a file other than the one it reads as.
function patchPath(raw, prefix) {
  let path = raw;
  if (path.startsWith('"')) {
    if (!/^"(?:[^"\\]|\\[0-3][0-7]{2}|\\[abfnrtv"\\])*"$/.test(path)) return null;
    const bytes = [];
    for (const part of path.slice(1, -1).match(/\\[0-3][0-7]{2}|\\.|[^\\]+/g) ?? []) {
      if (/^\\\d/.test(part)) bytes.push(Number.parseInt(part.slice(1), 8));
      else if (part.startsWith("\\")) bytes.push(ESCAPES[part[1]]);
      else bytes.push(...Buffer.from(part));
    }
    path = Buffer.from(bytes).toString("utf8");
  } else if (path.includes("\t")) {
    return null;
  }
  if (!path.startsWith(prefix)) return null;
  path = path.slice(prefix.length);
  return path.split("/").some((part) => part === "" || part === "." || part === "..") ? null : path;
}

// The [old, new] paths a "diff --git" header can stand for. Unquoted paths
// may hold spaces, so git tries every split; each one is kept here and the
// ---, +++, rename and copy lines that follow narrow them down.
function headerPaths(names) {
  const pairs = [];
  for (let at = names.indexOf(" "); at !== -1; at = names.indexOf(" ", at + 1)) {
    const old = patchPath(names.slice(0, at), "a/");
    const changed = patchPath(names.slice(at + 1), "b/");
    if (old !== null && changed !== null) pairs.push([old, changed]);
  }
  return pairs;
}

// The header lines that name a side of the change: [pattern, side,
// prefix]. git apply takes the path from these, not from the "diff --git"
// line, so each must name a path the header does.
const NAMING = [[/^--- /, 0, "a/"], [/^\+\+\+ /, 1, "b/"], [/^(rename|copy) from /, 0, ""], [/^(rename|copy) to /, 1, ""]];

// A mail header that makes git am decode the body before it reads the
// diff: then the text read here is not the text applied.
const ENCODED = /^content-(transfer-encoding:(?!\s*[78]bit\s*$)|type:(?!\s*text\/plain(;|\s*$)))/i;

// A patch over SHOW_LIMIT bytes is too large to show and review on the
// page by default: it is kept, flagged, and never merged without a human.
// One over MAX_BYTES is refused.
export const PATCH_SHOW_LIMIT = 2_000_000;
export const PATCH_MAX_BYTES = 64_000_000;

// The size of each file's part of a patch, largest first: [{ path, bytes }].
export function patchFileSizes(text) {
  return parsePatch(text).files.map(({ path, bytes }) => ({ path, bytes })).sort((one, other) => other.bytes - one.bytes);
}

export function inspectPatch(text) {
  const parsed = parsePatch(text);
  return {
    paths: [...parsed.paths].sort(),
    insertions: parsed.insertions,
    deletions: parsed.deletions,
    lines: parsed.insertions + parsed.deletions,
    // Stable across a clean rebase: the same change has the same id.
    id: parsed.id,
    // Stable also when only the unchanged lines around the hunks differ:
    // each file's path, mode, rename and binary bytes, and its added and
    // removed lines in order, with whether two runs of them touch. Context,
    // line numbers and hunk boundaries are left out.
    change: parsed.change,
    // Each file's share of the id, to say which files a replay moved.
    files: parsed.files.map(({ path, id }) => ({ path, id })),
    // Why the patch is not one git would write, or "". Such a patch is
    // refused: git am might apply text this reading did not count.
    malformed: parsed.malformed,
  };
}

// How a patch replayed on a newer base compares with the one approved, as
// stored with the approval ({ id, change }): "same" when only line numbers
// moved, "context" when only the unchanged lines around its hunks differ,
// "changed" otherwise. An approval stored before change ids existed has
// none, so for it any difference counts. The check and batch merging
// share this one rule.
export function compareReplay(approved, replayed) {
  if (!approved.id) return "changed";
  if (approved.id === replayed.id) return "same";
  return approved.change && approved.change === replayed.change ? "context" : "changed";
}

// The files whose part of the replayed patch differs from the earlier
// patch (both as inspectPatch reads them).
export function filesMoved(earlier, replayed) {
  const before = new Map(earlier.files.map((file) => [file.path, file.id]));
  return replayed.files.filter((file) => before.get(file.path) !== file.id).map((file) => file.path);
}

const DIFF_HEADER = /^diff --git (?:"?a\/(.+?)"?) (?:"?b\/(.+?)"?)$/;
// The lines git writes between "diff --git" and the first hunk.
const FILE_HEADER = /^(index |--- |\+\+\+ |old mode |new mode |deleted file mode |new file mode |similarity index |dissimilarity index |rename from |rename to |copy from |copy to |Binary files )/;
// Of those, the ones that are the change itself, not where it applies.
const HASHED_HEADER = /^(new file mode|deleted file mode|rename from|rename to|old mode|new mode|Binary files)/;
const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;
const BINARY = /^((literal|delta) \d+|[A-Za-z][0-9A-Za-z!#$%&()*+;<=>?@^_`{|}~-]*)$/;
// The line git format-patch starts each mail with. git am applies every
// mail in the file, so a second one is refused.
export const MAIL = /^From [0-9a-f]{40} Mon Sep 17 00:00:00 2001$/;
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
  const change = createHash("sha256");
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
  // Before the first blank line: the mail's own headers.
  let mailHeaders = true;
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
  // A line goes into the id and its file's share of it; a `kept` one, the
  // change itself rather than where it applies, into the change id too.
  const put = (piece, kept = true) => {
    hash.update(piece);
    file?.hash.update(piece);
    if (kept) change.update(piece);
  };
  // Where the file's added and removed lines stand: "none" yet, "in" a run
  // of them, or "apart" from the last run by unchanged lines or a hunk
  // boundary. Apart runs are marked in the change id, so a line moved
  // elsewhere is not an edit in place, however the hunks fall. A "\ No
  // newline" marker in a run is part of the change; after context, not.
  let run = "none";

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
        if (run === "in") run = "apart";
      } else if (!line.startsWith("\\")) {
        fail(index, "ends a hunk before its line counts");
        break;
      }
      if (oldLeft < 0 || newLeft < 0) {
        fail(index, "goes past its hunk's line counts");
        break;
      }
      if (/^[+-]/.test(line)) {
        if (run === "apart") change.update("~\n");
        run = "in";
      }
      put(`${line.replace(/\s+$/, "")}\n`, run === "in");
      if (oldLeft === 0 && newLeft === 0) state = "after";
      continue;
    }
    if (index > 0 && MAIL.test(line)) {
      fail(index, "starts a second mail");
      break;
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
      const pairs = header ? headerPaths(line.slice("diff --git ".length)) : [];
      if (pairs.length === 0) {
        fail(index, "is a diff header git does not write");
        break;
      }
      close(at);
      file = { pairs, start: at, bytes: 0, hash: createHash("sha256") };
      files.push(file);
      put(`diff ${header[1]} ${header[2]}\n`);
      run = "none";
      state = "header";
      continue;
    }
    if (state === "preamble") {
      if (line === "") mailHeaders = false;
      if (mailHeaders && ENCODED.test(line)) {
        fail(index, "makes git am decode the mail before it reads the diff");
        break;
      }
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
      if (state === "binary") put("\n");
      else state = "gap";
      continue;
    }
    if (state === "binary" && BINARY.test(line)) {
      put(`${line}\n`);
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
      // change itself does not. Where hunks start and end is not part of
      // the change id: a hunk may split or merge on a replay.
      put("@@\n", false);
      if (run === "in") run = "apart";
      continue;
    }
    if (state === "after" && line.startsWith("\\")) {
      put(`${line.replace(/\s+$/, "")}\n`, run === "in");
      continue;
    }
    if (state === "header" && line === "GIT binary patch") {
      put(`${line}\n`);
      state = "binary";
      continue;
    }
    if (state === "header" && FILE_HEADER.test(line)) {
      const naming = NAMING.find(([pattern]) => pattern.test(line));
      if (naming) {
        const [pattern, side, prefix] = naming;
        const raw = prefix ? line.replace(pattern, "").replace(/\t$/, "") : line.replace(pattern, "");
        if (!prefix || raw !== "/dev/null") {
          const path = patchPath(raw, prefix);
          const kept = file.pairs.filter((pair) => pair[side] === path);
          if (kept.length === 0) {
            fail(index, "names a path its diff header does not");
            break;
          }
          file.pairs = kept;
        }
      }
      if (HASHED_HEADER.test(line)) put(`${line}\n`);
      continue;
    }
    fail(index, "is not part of any file's change");
  }
  if (!malformed && state === "hunk") malformed = "the patch ends inside a hunk";
  if (state !== "trailer") close(Buffer.byteLength(String(text)));
  // Every path the header can still stand for is one git may write.
  for (const one of files) {
    for (const pair of one.pairs) pair.forEach((path) => paths.add(path));
    one.path = one.pairs[0][0];
  }

  return {
    paths,
    files: files.map(({ path, bytes, hash: share }) => ({ path, bytes, id: share.digest("hex").slice(0, 32) })),
    insertions,
    deletions,
    id: hash.digest("hex").slice(0, 32),
    change: change.digest("hex").slice(0, 32),
    malformed,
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
