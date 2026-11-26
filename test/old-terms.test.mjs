// Old stage names must not come back into what people read (web/ and docs/).

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const OLD_TERMS = ["merge step", "Merging", "merged without you", "merge lane", "Landed work", "Pull into my checkout", "Pull and restart",
  "merge without", "merges without", "merging without", "merged without"];

// Files that quote history on purpose. Add a path here only with a reason.
export const ALLOWED = [
  "docs/changelog", // the changelog records what releases were called
  "docs/decisions/", // decision records quote the names they replaced
];

const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
  e.name === "node_modules" ? [] : e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]);

export const findOldTerms = (files, read = (f) => readFileSync(f, "utf8")) => {
  const found = [];
  for (const file of files) {
    const rel = relative(root, file);
    if (ALLOWED.some((a) => rel.startsWith(a))) continue;
    if (!/\.(md|js|mjs|html|css)$/.test(rel)) continue;
    const text = read(file);
    for (const term of OLD_TERMS) if (text.includes(term)) found.push(`${rel}: ${term}`);
  }
  return found;
};

test("web/ and docs/ use no old stage names", () => {
  const files = [...walk(join(root, "web")), ...walk(join(root, "docs"))];
  assert.deepEqual(findOldTerms(files), []);
});

test("the guard fails when an old term is reintroduced and skips the allowlist", () => {
  const fixture = { [join(root, "web/x.js")]: "label: 'Landed work'", [join(root, "docs/ok.md")]: "fine", [join(root, "docs/changelog.md")]: "Merging" };
  const found = findOldTerms(Object.keys(fixture), (f) => fixture[f]);
  assert.deepEqual(found, ["web/x.js: Landed work"]);
});
