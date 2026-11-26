// The full suite runs once, in Check, on the tree that lands. The rebase
// agents run no tests of their own on a clean replay and only the touched
// files' tests after a conflict; the build prompt and AGENT.md never ask
// for the full suite twice.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const merge = read("flows/steps/check.jh");

test("both rebase prompts carry the test rule", () => {
  const rule = /const rebase_test_rule = "([^"]+)"/.exec(merge)[1];
  assert.match(rule, /replay applied cleanly, run no tests/);
  assert.match(rule, /only the tests for the files you touched while resolving, never npm test as a whole/);
  assert.match(rule, /Check runs the full suite afterwards/);
  const resolver = merge.slice(merge.indexOf("def resolve_conflicts("), merge.indexOf("def check_rebased(") > 0 ? merge.indexOf("def check_rebased(") : undefined);
  assert.match(resolver, /\$\{rebase_test_rule\}/);
  const run = merge.slice(merge.indexOf("export def run("));
  assert.match(run, /"rebase" => "- \$\{rebase_test_rule\}"/);
  assert.doesNotMatch(rule, /run (the )?full suite|run npm test(?! as)/i);
});

test("a clean replay in rebase mode returns before any agent or test call", () => {
  const run = merge.slice(merge.indexOf("export def run("));
  const clean = run.slice(run.indexOf('if mode == "rebase"'), run.indexOf("const facts"));
  assert.match(clean, /conflicts == "none"/);
  assert.doesNotMatch(clean, /prompt|run_check|npm test/);
  // The rebase lane passes the no-op check command (server/factory/freshen.test.mjs).
  assert.match(read("server/factory/freshen.mjs"), /check_cmd: "true", mode: "rebase"/);
});

test("the build prompt and AGENT.md ask for the full suite only once", () => {
  const agent = read("AGENT.md");
  const bullet = agent.split("\n").find((line) => line.startsWith("- **Tests are the contract.**"));
  assert.equal(bullet.match(/npm test/g).length, 2, "one by-hand run and one mention of the factory's full check");
  assert.match(bullet, /as a factory agent, stop at the tests that cover your change/);
  assert.equal(agent.match(/^npm test /gm).length, 1);
  const build = read("flows/steps/build.jh");
  assert.doesNotMatch(build, /npm test|full suite/);
  assert.match(build, /Run only the tests that cover what you changed/);
  assert.match(build, /Do not run the whole suite/);
});
