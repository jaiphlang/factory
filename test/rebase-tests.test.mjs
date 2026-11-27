// The full suite runs once, in Integrate, on the tree that lands. The agent
// that resolves a conflict runs only the touched files' tests; the build
// prompt and AGENT.md never ask for the full suite twice.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const integrate = read("flows/integrate.jh");

test("the recover prompt carries the test rule", () => {
  const rule = /const recover_test_rule = "([^"]+)"/.exec(integrate)[1];
  assert.match(rule, /only the tests for the files you touched while resolving, never npm test as a whole/);
  assert.match(rule, /Integrate runs the full suite afterwards/);
  const resolver = integrate.slice(integrate.indexOf("def resolve_conflicts("), integrate.indexOf("script plan_of"));
  assert.match(resolver, /\$\{recover_test_rule\}/);
  assert.doesNotMatch(rule, /run (the )?full suite|run npm test(?! as)/i);
});

test("Integrate runs the full tests once on the combined tree, and again only on prefixes when they fail", () => {
  const main = integrate.slice(integrate.indexOf("export def main("));
  assert.equal(main.match(/test_prefix\(/g).length, 1, "one run on the whole batch");
  assert.match(main, /"failed" => bisect\(/);
  const tests = integrate.slice(integrate.indexOf("def run_tests("), integrate.indexOf("export def test_prefix("));
  assert.match(tests, /tests\.run_check\(dir, command, "integrate"\)/);
  assert.match(tests, /land_step\.flow_tests\(/, "a workflows-only batch runs the flow tests");
});

test("the build prompt and AGENT.md ask for the full suite only once", () => {
  const agent = read("AGENT.md");
  const bullet = agent.split("\n").find((line) => line.startsWith("- **Tests are the contract.**"));
  assert.equal(bullet.match(/npm test/g).length, 2, "one by-hand run and one mention of the factory's full check");
  assert.match(bullet, /as a factory agent, stop at the tests that cover your change/);
  assert.equal(agent.match(/^npm test /gm).length, 1);
  const build = read("flows/build.jh");
  assert.doesNotMatch(build, /npm test|full suite/);
  assert.match(build, /Run only the tests that cover what you changed/);
  assert.match(build, /Do not run the whole suite/);
});
