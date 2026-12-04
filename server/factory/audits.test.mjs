// Filing an audit finding: one issue per fingerprint, a workflow change
// needs a human, and untrusted evidence stays untrusted.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { Store } from "../ledger/index.mjs";
import { fileFinding } from "./audits.mjs";
import { mergeDecision } from "./gates.mjs";

test("filing an audit finding maps its severity onto priority and stores none", async () => {
  const f = { store: new Store(mkdtempSync(join(tmpdir(), "audit-"))) };
  const cases = [
    ["info", "low"], ["low", "low"], ["medium", "medium"], ["high", "high"], ["critical", "high"],
  ];
  for (const [severity, priority] of cases) {
    assert.equal(await fileFinding(f, { title: severity, body: "x", fingerprint: `fp-${severity}`, severity }, "security", "r1"), true);
    const issue = f.store.listIssues().find((item) => item.fingerprint === `fp-${severity}`);
    assert.equal(issue.priority, priority, severity);
    assert.equal("severity" in issue, false, severity);
  }
});

const dir = mkdtempSync(join(tmpdir(), "audit-findings-"));
const store = new Store(dir);
const factory = {
  store,
  policy: { auto_merge: "on", risk_threshold: 10, auto_merge_max_lines: 500, sensitive_paths: [] },
  config: { flowsRel: "flows" },
};

after(() => rmSync(dir, { recursive: true, force: true }));

const finding = (fingerprint, extra = {}) => ({
  title: "Fix the repeated failure", severity: "high", location: "flows/build.jh", body: "Two runs failed the same check.", fingerprint, ...extra,
});
const filed = (fingerprint) => store.listIssues().filter((issue) => issue.fingerprint === fingerprint);

test("a finding is filed once, a rejected one stays rejected, and a delivered one comes back", async () => {
  assert.equal(await fileFinding(factory, finding("improvement:once"), "improvement", "run-1"), true);
  assert.equal(filed("improvement:once").length, 1);
  assert.equal(filed("improvement:once")[0].state, "queued");
  assert.equal(filed("improvement:once")[0].source, "audit:improvement");
  assert.equal(await fileFinding(factory, finding("improvement:once"), "improvement", "run-2"), false);
  assert.equal(filed("improvement:once").length, 1);

  await store.transition(filed("improvement:once")[0], "rejected", "human", "Accepted risk.");
  assert.equal(await fileFinding(factory, finding("improvement:once"), "improvement", "run-3"), false);

  assert.equal(await fileFinding(factory, finding("improvement:back"), "improvement", "run-4"), true);
  await store.transition(filed("improvement:back")[0], "done", "factory");
  assert.equal(await fileFinding(factory, finding("improvement:back"), "improvement", "run-5"), true);
  assert.equal(filed("improvement:back").length, 2);
});

test("untrusted evidence marks the issue, and a trusted mention does not", async () => {
  const outside = await store.createIssue({ title: "Outside report", body: "A note.", untrusted: "octocat" });
  const trusted = await store.createIssue({ title: "Our own", body: "A note." });
  const imported = await store.createIssue({ title: "From GitHub", body: "A note.", external: { type: "github", author: "octocat", trusted: false } });

  assert.equal(await fileFinding(factory, finding("improvement:untrusted", { untrusted: outside.id, body: `Evidence includes ${outside.id}.` }), "improvement", "run-6"), true);
  assert.equal(filed("improvement:untrusted")[0].untrusted, outside.id);

  assert.equal(await fileFinding(factory, finding("improvement:trusted", { body: `See ${trusted.id}.` }), "improvement", "run-7"), true);
  assert.equal(filed("improvement:trusted")[0].untrusted, "");

  assert.equal(await fileFinding(factory, finding("improvement:imported", { body: `See ${imported.id}.` }), "improvement", "run-8"), true);
  assert.equal(filed("improvement:imported")[0].untrusted, imported.id);
});

test("a workflow change is a proposal that needs a human", async () => {
  assert.equal(await fileFinding(factory, finding("improvement:flows", { proposal: "flows", body: "Change flows/build.jh so the repair stops." }), "improvement", "run-9"), true);
  const issue = filed("improvement:flows")[0];
  assert.equal(issue.type, "flows");
  assert.equal(issue.state, "ready");
  assert.equal(issue.risk, 10);
  assert.match(issue.plan, /Change flows\/build.jh/);
  assert.equal(issue.source, "audit:improvement");
  const decision = mergeDecision(factory, issue, { paths: ["src/app.js"], lines: 4 });
  assert.equal(decision.auto, false);
  assert.match(decision.reasons.join(" "), /workflow edits always need a human/);
});
