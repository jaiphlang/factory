import assert from "node:assert/strict";
import { test } from "node:test";

import { parseIssue, serializeIssue } from "./issue-file.mjs";
import { remapRisk } from "./issue-shape.mjs";

const issue = {
  id: "I-0007", type: "change", title: "Fix the flaky\nretry test", state: "review", source: "github", kind: "bug", priority: "high", safety: 9, suggested_safety: 7, tier: "deep", effort: "high",
  fingerprint: "", summary: "One line: with a colon", attempts: 2, fresh: false, review_fixes: 1, requests_from: 1, failed_from: "", after_closed: "", limit_retries: 0, interruptions: 1, interventions: 1,
  approved_patch_id: "", approved_change_id: "", commit: "", landed_at: null, reverted_by: "",
  patch: { files: 1, insertions: 2, deletions: 0, paths: ["a.js"], check: "passed", id: "abc" },
  submitted: { file: "fix.patch", base_sha: "0123456789abcdef", author: "Sam Submitter", email: "sam@example.invalid" },
  confidence: { score: 5, reason: "requirements", note: "Guessed the module.", assumptions: ["the parser"] }, quality: { score: null, note: "", agreement: "" },
  review: { status: "approve", summary: "Two\nlines", notes: "" }, key_changes: null, merge: { auto: false, reasons: ["safety 1 is below your minimum of 8"] },
  external: null, parent: "I-0003", children: [], after: "I-0006", child: "api", hold: "", delegated: { child: "web", issue: "I-0042", state: "building", error: "" }, untrusted: "", audited: "I-0002", upstream: "", undoes: "",
  form: [{ id: "module", label: "Which module?", type: "radio", options: ["parser", "cli"], required: true, default: "" }], created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-02T00:00:00.000Z",
  body: "Steps:\n\n---\n\n# A heading in the request\n<!-- factory:section plan -->\nnot a real section",
  plan: "### Goal\nFix it.", question: "", feedback: "", error: "",
  thread: [
    { at: "2026-01-01T01:00:00.000Z", by: "agent", kind: "question", text: "Which module?" },
    { at: "2026-01-01T02:00:00.000Z", by: "human", kind: "answer", text: "The parser.\n\\<!-- factory:message {} -->" },
  ],
};

test("an issue file round-trips exactly, whatever the text contains", async () => {
  const text = serializeIssue(issue);
  const back = parseIssue(text);
  assert.deepEqual({ ...back, history: undefined, runs: undefined }, { ...issue, history: undefined, runs: undefined });
  assert.equal(serializeIssue(back), text);
});

test("the file reads as Markdown: a title, then the request", async () => {
  const text = serializeIssue(issue);
  assert.match(text, /^---\nid: "I-0007"\n/);
  assert.match(text, /\n# I-0007: Fix the flaky retry test\n/);
  assert.match(text, /<!-- factory:section request -->\nSteps:/);
  assert.match(text, /\n\\<!-- factory:section plan -->\nnot a real section/, "a forged marker in the request is escaped");
});

test("a file written before tier, effort, delegation and forms existed still loads", async () => {
  const old = serializeIssue(issue).replace(/^(tier|effort|delegated|form|requests_from|child|hold): .*\n/gm, "");
  const back = parseIssue(old);
  assert.equal(back.tier, undefined);
  assert.equal(back.delegated, undefined);
  assert.equal(back.form, undefined);
  assert.equal(back.requests_from, undefined);
  assert.equal(back.child, undefined);
  assert.equal(back.hold, undefined);
  assert.equal(back.title, issue.title);
});

test("a file written before priorities existed loads as medium; a set one round-trips", async () => {
  const old = serializeIssue(issue).replace(/^priority: .*\n/m, "");
  assert.equal(parseIssue(old).priority, "medium");
  assert.equal(parseIssue(serializeIssue({ ...issue, priority: "low" })).priority, "low");
  assert.equal(parseIssue(serializeIssue({ ...issue, priority: "very high" })).priority, "very high");
  assert.equal(parseIssue(serializeIssue({ ...issue, priority: "lowest" })).priority, "lowest");
  assert.match(serializeIssue(issue), /\npriority: "high"\n/);
});

test("a file that named a model loads it as a tier", async () => {
  for (const [model, tier] of [["sonnet", "quick"], ["opus", "deep"], ["", ""]]) {
    const old = serializeIssue(issue).replace(/^tier: .*$/m, `model: ${JSON.stringify(model)}`);
    const back = parseIssue(old);
    assert.equal(back.tier, tier);
    assert.equal("model" in back, false);
  }
});

// A file written before safety: its header has risk and suggested_risk.
const before = (risk, suggested) => serializeIssue(issue)
  .replace(/^safety: .*$/m, `risk: ${JSON.stringify(risk)}`)
  .replace(/^suggested_safety: .*$/m, `suggested_risk: ${JSON.stringify(suggested)}`);
const loaded = (text) => {
  const read = parseIssue(text);
  remapRisk(read);
  return read;
};

test("an issue stored before safety reads its risk as safety 11 minus it, labels too", async () => {
  assert.equal(loaded(before("high", "")).safety, 1);
  assert.equal(loaded(before("low", "")).safety, 9);
  assert.equal(loaded(before(4, 3)).safety, 7);
  assert.equal(loaded(before(4, 3)).suggested_safety, 8);
  assert.equal(loaded(before("", "")).safety, undefined, "no rating stays none");
  const read = loaded(before(4, 3));
  assert.equal("risk" in read || "suggested_risk" in read, false);
  assert.match(serializeIssue(read), /\nsafety: 7\nsuggested_safety: 8\n/, "written back, it says safety");
});

test("serializeIssue does not write severity; an old header still parses the key", async () => {
  assert.equal(/\nseverity: /.test(serializeIssue(issue)), false);
  const old = serializeIssue(issue).replace(/\npriority: /, "\nseverity: \"high\"\npriority: ");
  assert.equal(parseIssue(old).severity, "high");
  assert.equal(/\nseverity: /.test(serializeIssue({ ...issue, severity: "high" })), false);
});

test("a file written before suggested_safety existed still loads; a set one round-trips", async () => {
  const old = serializeIssue(issue).replace(/^suggested_safety: .*\n/m, "");
  assert.equal(parseIssue(old).suggested_safety, undefined);
  assert.equal(parseIssue(serializeIssue({ ...issue, suggested_safety: 4 })).suggested_safety, 4);
  assert.match(serializeIssue(issue), /\nsuggested_safety: 7\n/);
});
