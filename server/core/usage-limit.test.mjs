import assert from "node:assert/strict";
import { test } from "node:test";

import { hitUsageLimit } from "./text.mjs";

test("an agent's usage-limit message counts", () => {
  assert.equal(hitUsageLimit("run build failed (exit 1)\n\nClaude AI usage limit reached|1765640000"), true);
  assert.equal(hitUsageLimit("Error: You've hit your session limit"), true);
  assert.equal(hitUsageLimit("RetriableError: [resource_exhausted] Error"), false);
});

test("a test named after a usage limit in a run's test output does not count", () => {
  const output = [
    "run build failed (exit 1)",
    "# Subtest: a prompt that failed on a usage limit marks its provider out of quota and holds the gate",
    "ok 137 - a prompt that failed on a usage limit marks its provider out of quota and holds the gate",
    "not ok 138 - a rate limit test",
    "✔ a usage limit test (3ms)",
    "✖ a rate-limit test (3ms)",
    "  ▸ the usage limit holds",
    "# fail 2",
  ].join("\n");
  assert.equal(hitUsageLimit(output), false);
  assert.equal(hitUsageLimit(`${output}\nError: usage limit reached`), true);
});
