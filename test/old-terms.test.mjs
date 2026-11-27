// Old stage names must not come back into what people read (web/ and docs/),
// and the check's old internal names must not come back into the code.
// Stored state ids (merging, reviewed, …) and API fields stay; a line that
// reads one is marked "stored stage id", and a line that reads a stored def
// name is marked "stored def name".

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const OLD_TERMS = ["merge step", "Merging", "merged without you", "merge lane", "Landed work", "Pull into my checkout", "Pull and restart",
  "merge without", "merges without", "merging without", "merged without"];

// Internal names of the check, beyond what people read.
export const INTERNAL_TERMS = ["nextToMerge", "merge step", "merge lane"];

// The check's stage key. A match is the old key, not a stored id or an API field.
const STAGE_KEY = [
  /\bnextToMerge\b/,
  /\bstage === ["']merge["']/,
  /\bstage !== ["']merge["']/,
  /\bstage:\s*["']merge["']/,
  /flows\/merge\.jh\b/,
  /\bmerge:\s*\{\s*from:/,
];

// Files that quote history on purpose. Add a path here only with a reason.
export const ALLOWED = [
  "docs/changelog", // the changelog records what releases were called
  "docs/decisions/", // decision records quote the names they replaced
  "CHANGELOG.md",
  "test/fixtures/old-ledger/", // a ledger from before the stage key was check
  "test/old-terms.test.mjs", // this guard quotes the names it forbids
];

const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  if (entry.name === "node_modules" || entry.name === "vendor" || entry.name === ".jaiph") return [];
  const path = join(dir, entry.name);
  return entry.isDirectory() ? walk(path) : [path];
});

const allowed = (rel) => ALLOWED.some((prefix) => rel === prefix || rel.startsWith(prefix));

export const findOldTerms = (files, terms = OLD_TERMS, read = (file) => readFileSync(file, "utf8")) => {
  const found = [];
  for (const file of files) {
    const rel = relative(root, file);
    if (allowed(rel)) continue;
    if (!/\.(md|js|mjs|html|css|jh|json)$/.test(rel)) continue;
    const text = read(file);
    for (const term of terms) if (text.includes(term)) found.push(`${rel}: ${term}`);
  }
  return found;
};

export const findStageKey = (files, read = (file) => readFileSync(file, "utf8")) => {
  const found = [];
  for (const file of files) {
    const rel = relative(root, file);
    if (allowed(rel)) continue;
    if (!/\.(mjs|js|jh|md|json)$/.test(rel)) continue;
    const lines = read(file).split("\n");
    lines.forEach((line, index) => {
      if (line.includes("stored stage id")) return;
      for (const pattern of STAGE_KEY) {
        if (pattern.test(line)) found.push(`${rel}:${index + 1}: ${line.trim()}`);
      }
    });
  }
  return found;
};

// The defs the stages replaced (docs/contract.md). Source may read one only
// from stored data (a run record, a label); such a line is marked
// "stored def name". Tests are left out: they hold stored data on purpose.
export const OLD_DEFS = ["review_patch", "check_patch", "review_merge", "edit_flows"];

export const findOldDefs = (files, read = (file) => readFileSync(file, "utf8")) => {
  const found = [];
  for (const file of files) {
    const rel = relative(root, file);
    if (allowed(rel) || /\.test\.(mjs|jh)$/.test(rel)) continue;
    if (!/\.(mjs|js|jh|json)$/.test(rel)) continue;
    read(file).split("\n").forEach((line, index) => {
      if (line.includes("stored def name")) return;
      for (const name of OLD_DEFS) if (new RegExp(`\\b${name}\\b`).test(line)) found.push(`${rel}:${index + 1}: ${name}`);
    });
  }
  return found;
};

// The line is New, Triage, Plan, Build, Review, Integrate, Done, Closed
// (docs/contract.md). Check and Land are not stages any more, and the
// names of the off-lane rebase and the old pull step must not come back
// into what people read. Each pattern is matched per line; a line marked
// "stored def name" or "stored stage id" quotes stored data on purpose.
export const OLD_STAGE_PATTERNS = [
  [/\bCheck (station|stage|step|circle)\b/, "Check as a stage"],
  [/\bthe Check\b/, "Check as a stage"],
  [/(→|->) ?Check\b|\bCheck ?(→|->)/, "Check as a stage"],
  [/\b(Build|Review), Check\b|\bCheck, (Review|Land)\b/, "Check as a stage"],
  [/\["Check",|"Check"\]/, "Check as a stage"],
  [/\bLand (station|stage|step|circle)\b/, "Land as a stage"],
  [/\bthe Land\b/, "Land as a stage"],
  [/(→|->) ?Land\b|\bLand ?(→|->)/, "Land as a stage"],
  [/\bReview, Land\b|\bLand, (then )?(Done|Closed)\b/, "Land as a stage"],
  [/\["Land",|"Land"\]/, "Land as a stage"],
  [/\bfreshen/i, "freshen"],
  [/rebase \(off the lane\)/, "rebase (off the lane)"],
  [/\breview_merge\b/, "review_merge"],
  [/\bcheck_patch\b/, "check_patch"],
  [/\bpull_into\b/, "pull_into"],
  [/\bafter_pull\b/, "after_pull"],
];

// Phase 3 of the redesign (sync, undo and ship) removes pull_into and
// after_pull from the workflows; until it lands they are tolerated in
// flows/ only, which this guard does not read.
export const findOldStageNames = (files, read = (file) => readFileSync(file, "utf8")) => {
  const found = [];
  for (const file of files) {
    const rel = relative(root, file);
    if (allowed(rel)) continue;
    if (!/\.(md|js|mjs|html|css|jh|json|txt)$/.test(rel)) continue;
    read(file).split("\n").forEach((line, index) => {
      if (line.includes("stored def name") || line.includes("stored stage id")) return;
      for (const [pattern, name] of OLD_STAGE_PATTERNS) if (pattern.test(line)) found.push(`${rel}:${index + 1}: ${name}`);
    });
  }
  return found;
};

const source = () => [
  ...walk(join(root, "server")),
  ...walk(join(root, "flows")),
  ...walk(join(root, "web")),
  ...walk(join(root, "docs")),
  ...walk(join(root, "test")),
  join(root, "contract.json"),
];

test("web/ and docs/ use no old stage names", () => {
  const files = [...walk(join(root, "web")), ...walk(join(root, "docs"))];
  assert.deepEqual(findOldTerms(files), []);
});

test("server, flows and the contract use no old internal stage names", () => {
  const files = [...walk(join(root, "server")), ...walk(join(root, "flows")), join(root, "contract.json")];
  assert.deepEqual(findOldTerms(files, INTERNAL_TERMS), []);
});

test("no nextToMerge or merge stage key remains, stored ids aside", () => {
  assert.deepEqual(findStageKey(source()), []);
});

test("the guard fails when an old term is reintroduced and skips the allowlist", () => {
  const fixture = { [join(root, "web/x.js")]: "label: 'Landed work'", [join(root, "docs/ok.md")]: "fine", [join(root, "docs/changelog.md")]: "Merging" };
  const found = findOldTerms(Object.keys(fixture), OLD_TERMS, (file) => fixture[file]);
  assert.deepEqual(found, ["web/x.js: Landed work"]);
});

test("the stage-key guard fails on the old key and skips a stored id", () => {
  const bad = join(root, "server/factory/x.mjs");
  const kept = join(root, "server/factory/kept.mjs");
  const files = { [bad]: 'if (stage === "merge") {}\n', [kept]: 'return stage === "merge" ? "check" : stage; // stored stage id\n' };
  const found = findStageKey(Object.keys(files), (file) => files[file]);
  assert.deepEqual(found, ['server/factory/x.mjs:1: if (stage === "merge") {}']);
});

test("server, web and flows call the stages by their new names, stored def names aside", () => {
  const files = [...walk(join(root, "server")), ...walk(join(root, "web")), ...walk(join(root, "flows")), join(root, "contract.json")];
  assert.deepEqual(findOldDefs(files), []);
});

test("the def guard fails on an old def name and skips a stored one and tests", () => {
  const bad = join(root, "server/factory/x.mjs");
  const kept = join(root, "web/lib/kept.js");
  const spec = join(root, "server/factory/x.test.mjs");
  const files = { [bad]: 'return ["review_patch", {}];\n', [kept]: 'const PHASES = { check_patch: "check" }; // stored def name\n', [spec]: 'def: "edit_flows"\n' };
  assert.deepEqual(findOldDefs(Object.keys(files), (file) => files[file]), ["server/factory/x.mjs:1: review_patch"]);
});

test("the UI and the docs name the stages of the new line only", () => {
  const files = [...walk(join(root, "web")), ...walk(join(root, "docs")), join(root, "README.md")];
  assert.deepEqual(findOldStageNames(files), []);
});

test("the stage-name guard fails on Check or Land as a stage and on the old step names, and skips stored data", () => {
  const ui = join(root, "web/x.js");
  const doc = join(root, "docs/x.md");
  const kept = join(root, "web/kept.js");
  const files = {
    [ui]: 'const STAGES = [["Check", "replays"]];\nconst ok = "Check now";\n',
    [doc]: "Build → Check → Review\nThe check command runs.\nThe Land station commits.\nRun after_pull, then pull_into; freshen it.\nIt was rebase (off the lane).\n",
    [kept]: 'const PHASES = { check_patch: "integrate" }; // stored def name\n',
  };
  assert.deepEqual(findOldStageNames(Object.keys(files), (file) => files[file]), [
    "web/x.js:1: Check as a stage",
    "docs/x.md:1: Check as a stage",
    "docs/x.md:3: Land as a stage",
    "docs/x.md:4: freshen",
    "docs/x.md:4: pull_into",
    "docs/x.md:4: after_pull",
    "docs/x.md:5: rebase (off the lane)",
  ]);
});
