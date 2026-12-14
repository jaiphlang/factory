// README Requirements must not claim Claude-only support. It names Cursor
// and Codex as experimental and links to the workflows page. The sentences
// on that page and in capacity.md stay theirs; this test does not pin them.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const readme = readFileSync(join(root, "README.md"), "utf8");

const requirements = () => {
  const start = readme.indexOf("## Requirements");
  const end = readme.indexOf("\n## ", start + 1);
  assert.ok(start >= 0 && end > start, "Requirements section");
  return readme.slice(start, end);
};

test("README Requirements names Cursor and Codex as experimental", () => {
  const section = requirements();
  assert.doesNotMatch(section, /Only Claude is supported/);
  assert.match(section, /Cursor and Codex[^.\n]*experimental/);
  assert.match(section, /\[[^\]]+\]\(docs\/workflows\.md(?:#[^)]+)?\)/);
});
