// Triage's prompt for a submitted patch: no `after` on an issue that has not
// landed unless the request asks for it (docs/pipeline.md#how-triage-cuts-the-work).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const prompt = readFileSync(join(root, "flows/triage.jh"), "utf8").replace(/\s+/g, " ");

test("triage leaves after empty on a submitted patch unless the request asks for it", () => {
  assert.match(prompt, /Leave "after" "" unless the request asks for the patch to wait for an issue that has not landed/);
  assert.doesNotMatch(prompt, /Set "after" when it depends on another issue\./, "the old rule is gone");
  assert.match(prompt, /Overlap with another issue is not a reason: Integrate merges it\./);
});

test("the docs say the same", () => {
  const docs = readFileSync(join(root, "docs/pipeline.md"), "utf8");
  assert.match(docs, /Triage does not set `after` on a submitted patch unless the request asks for it\./);
});
