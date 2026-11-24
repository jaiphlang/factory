import assert from "node:assert/strict";
import { test } from "node:test";

import { REDACTED, redactSecrets } from "./redact.mjs";

test("named secrets, bearer tokens, prefixed tokens and URL passwords are masked", () => {
  const text = [
    "GITHUB_TOKEN=ghx-abc123 npm test",
    "api_key: 'hunter2'",
    "Authorization: Bearer abcdefghijklmnop",
    "key sk-ant-api03-SECRETVALUE and ghp_0123456789abcdefABCDEF",
    "AKIAABCDEFGHIJKLMNOP",
    "https://bot:pa55word@example.com/repo.git",
  ].join("\n");
  const out = redactSecrets(text);
  for (const secret of ["ghx-abc123", "hunter2", "abcdefghijklmnop", "SECRETVALUE", "ghp_0123", "AKIAABCD", "pa55word"]) assert.ok(!out.includes(secret), secret);
  assert.match(out, /GITHUB_TOKEN=\[redacted\] npm test/);
  assert.match(out, /https:\/\/bot:\[redacted\]@example\.com/);
  assert.ok(out.includes(REDACTED));
});

test("ordinary text is left alone", () => {
  const text = "Merging without you: up to risk 3, at most 200 lines. Run npm test && jaiph test flows.";
  assert.equal(redactSecrets(text), text);
  assert.equal(redactSecrets(undefined), "");
});
