// Integrate tests every tree it would land against the running factory's
// contract. The check itself is tested on real workflows in
// flows/contract.test.jh; these tests cover where Integrate runs it, and the
// prompts that state the rule.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const flow = (name) => readFileSync(new URL(`../flows/${name}`, import.meta.url), "utf8");

test("Integrate checks the contract on every tree it tests, and a break fails that patch like the tests", () => {
  const source = flow("integrate.jh");
  const tested = source.slice(source.indexOf("export def test_prefix("), source.indexOf("export def bisect("));
  assert.ok(tested.indexOf("contract.broken_in(") > tested.indexOf("run_tests("), "after the tests, on the same tree");
  assert.match(tested.replace(/\s+/g, " "), /The patch changes a def the running factory calls, so landing would refuse it\. Never remove a required def or change its parameters: add a new optional def instead, or make the change in two steps\./);
  assert.match(tested, /return "failed"/);
  // A failed result goes back to build with that output (integrate-settle.mjs).
  assert.match(readFileSync(new URL("../server/factory/integrate-settle.mjs", import.meta.url), "utf8"), /function failMember\(/);
});

test("the builder prompt lists the required defs from contract.json, with the rule", () => {
  const source = flow("build.jh");
  assert.match(source, /const required = contract\.contract_script\("list"\)/);
  const block = source.slice(source.indexOf("<factory_contract>"), source.indexOf("</factory_contract>"));
  assert.match(block, /\$\{required\}/);
  assert.match(block.replace(/\s+/g, " "), /Never remove one or change its parameters: the check refuses that patch\. Add a new optional def instead, or make the change in two steps\./);
});

test("the review prompts flag a change to a required def as blocking", () => {
  const source = flow("review.jh");
  const role = source.slice(source.indexOf("const reviewer_role"), source.indexOf("export script ui_text_review")).replace(/\s+/g, " ");
  assert.match(role, /A change to the name or parameters of a def the running factory calls \(listed under <factory_contract>\) is a blocking finding: answer "reject" and name the def\./);
  const review = source.slice(source.indexOf("def review_within("), source.indexOf("# The review stage."));
  assert.match(review, /\$\{reviewer_role\}/);
  assert.match(review, /<factory_contract>\s*\$\{required\}\s*<\/factory_contract>/);
});
