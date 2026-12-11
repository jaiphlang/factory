// The gates on an agent-reviewed patch: what always waits for a person.
// Whether a replayed patch is still the approved change is Integrate's
// guard (integrate-settle.test.mjs, compareReplay in core/patch.mjs).

import assert from "node:assert/strict";
import { test } from "node:test";

import { mergeDecision } from "./gates.mjs";
import { splitIssue } from "./intake.mjs";
import { referencedIssues } from "./stages.mjs";
import { updateInPlace } from "../core/recipe.mjs";

const AUTO_POLICY = { min_safety: 8, auto_land: "low", auto_land_max_lines: 200, sensitive_paths: [] };
const SMALL = { lines: 4, paths: ["src/a.js"] };
const AUDIT_REASON = /it was filed by the security_audit audit, and audit findings need a human to approve the patch/;

// A low-risk, reviewed, small, non-sensitive patch: it merges by itself
// unless the issue's origin holds it.
const ready = (fields) => ({ id: "I-0001", type: "change", safety: 10, external: null, untrusted: "", audited: "", review: { status: "approve" }, patch: { check: "passed" }, ...fields });
const decide = (issue) => mergeDecision({ policy: AUTO_POLICY }, issue, SMALL);

test("a patch for an audit finding always waits for a human", () => {
  const decision = decide(ready({ source: "audit:security_audit" }));
  assert.equal(decision.auto, false);
  assert.equal(decision.reasons.length, 1);
  assert.match(decision.reasons[0], AUDIT_REASON);
  assert.equal(decide(ready({ source: "audit:improvement_audit" })).auto, false, "any audit, not only the known ones");
});

test("the same patch from a human merges, and untrusted input still waits", () => {
  assert.deepEqual(decide(ready({ source: "human" })), { auto: true, reasons: [] });
  const external = decide(ready({ source: "import:github", external: { type: "github", author: "mallory", trusted: false } }));
  assert.equal(external.auto, false);
  assert.match(external.reasons.join(), /whom the import did not mark trusted/);
});

test("issues derived from an audit finding keep the gate", () => {
  const derived = decide(ready({ id: "I-0005", source: "human", audited: "I-0001" }));
  assert.equal(derived.auto, false);
  assert.match(derived.reasons.join(), /includes input from I-0001, which an audit filed, and audit findings need a human/);
});

function splitFactory(existing) {
  const created = [];
  const factory = {
    policy: AUTO_POLICY,
    planGate: () => "plan_review",
    dependency: () => "",
    store: {
      say: () => {},
      transition: (issue, to) => { issue.state = to; },
      saveIssue: () => {},
      update(ref, recipe, options) { const target = updateInPlace((id) => this.getIssue?.(id), ref, recipe, options); this.saveIssue?.(target); return target; },
      draft(ref) { return typeof ref === "string" ? this.getIssue?.(ref) : ref; },
      getIssue: (id) => existing.find((issue) => issue.id === id) ?? null,
      createIssue: (fields) => {
        const made = { ...fields, id: `I-00${10 + created.length}`, thread: [] };
        created.push(made);
        return made;
      },
    },
  };
  return { factory, created };
}

test("splitting or folding an audit finding carries its origin, so the patch still waits", async () => {
  const target = { id: "I-0002", source: "human", title: "older", body: "", untrusted: "", audited: "", thread: [] };
  const { factory, created } = splitFactory([target]);
  const finding = { id: "I-0001", source: "audit:security_audit", state: "triaging", title: "finding", body: "", priority: "medium", external: null, untrusted: "", audited: "" };
  const plan = "### Goal\nFix it.";
  await splitIssue(factory, finding, [{ title: "part", plan, summary: "s" }, { title: "folded", plan, summary: "s", existing: "I-0002" }]);
  assert.equal(created[0].audited, "I-0001");
  assert.equal(target.audited, "I-0001");
  // The folded issue was filed by a human: only the carried origin holds it.
  assert.deepEqual(decide(ready({ ...target, safety: 10 })).reasons, ["it includes input from I-0001, which an audit filed, and audit findings need a human to approve the patch"]);
  assert.match(decide(ready({ ...created[0], safety: 10 })).reasons.join(), AUDIT_REASON);
});

test("referencing an audit finding marks the issue that references it", () => {
  const finding = { id: "I-0001", title: "finding", state: "queued", source: "audit:docs_parity", body: "", plan: "", external: null, untrusted: "", audited: "" };
  const issue = { id: "I-0003", source: "human", body: "Like I-0001.", feedback: "", plan: "", thread: [], untrusted: "", audited: "" };
  referencedIssues({ store: { getIssue: (id) => (id === finding.id ? finding : null) } }, issue);
  assert.equal(issue.audited, "I-0001");
  assert.equal(issue.untrusted, "", "an audit finding is not untrusted input");
  assert.equal(decide(ready(issue)).auto, false);
});
