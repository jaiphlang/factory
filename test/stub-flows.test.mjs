// The stub workflow set (test/fixtures/stub-flows) stands in for the shipped
// flows in every test factory. It must export exactly what the shipped
// factory.jh and contract.json export, and no test factory may load the
// shipped flows.

import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { stubFlows } from "./stub-flows.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const contract = JSON.parse(readFileSync(join(root, "contract.json"), "utf8"));

// name -> parameters, in order, of each `export def` of a workflow entry file.
function exported(source) {
  const defs = {};
  for (const [, name, params] of source.matchAll(/^export def (\w+)\(([^)]*)\)/gm)) {
    defs[name] = params.split(",").map((param) => param.trim()).filter(Boolean);
  }
  return defs;
}

const sameParams = (left, right) => JSON.stringify(left) === JSON.stringify(right);

// What differs between the stub's defs and the shipped ones (or contract.json's), as one line each.
function differences(stub, shipped, against) {
  const problems = [];
  for (const [name, params] of Object.entries(shipped)) {
    if (!(name in stub)) problems.push(`the stub does not export ${against} def ${name}`);
    else if (!sameParams(stub[name], params)) problems.push(`${name}(${stub[name]}) differs from ${against} ${name}(${params})`);
  }
  return problems;
}

const stubSource = readFileSync(join(stubFlows, "factory.jh"), "utf8");
const shippedSource = readFileSync(join(root, "flows", "factory.jh"), "utf8");
const contractDefs = { ...contract.defs, ...contract.optional };

test("the stub exports every def of contract.json with the same parameters, and the shipped factory.jh's exactly", () => {
  const stub = exported(stubSource);
  assert.deepEqual(differences(stub, contract.defs, "contract.json"), []);
  assert.deepEqual(differences(stub, contract.optional, "contract.json"), []);
  const shipped = exported(shippedSource);
  assert.deepEqual(differences(stub, shipped, "shipped"), []);
  // capacity_quota is the new optional def the shipped flows do not export yet (the two-step rule).
  assert.deepEqual(Object.keys(stub).filter((name) => !(name in shipped) && name !== "capacity_quota"), [], "the stub exports a def the shipped factory.jh does not");
  for (const name of Object.keys(contractDefs).filter((name) => name !== "capacity_quota")) assert.ok(name in shipped, `${name} is in contract.json but not in the shipped factory.jh`);
});

test("the parity check fails when a def or a parameter differs", () => {
  const shipped = exported(shippedSource);
  const missing = exported(stubSource.replace("export def selfcheck()", "export def selfcheck_gone()"));
  assert.match(differences(missing, shipped, "shipped").join("\n"), /does not export shipped def selfcheck/);
  assert.match(differences(missing, contract.defs, "contract.json").join("\n"), /does not export contract.json def selfcheck/);
  const changed = exported(stubSource.replace("export def agent_ping(readings)", "export def agent_ping(readings, extra)"));
  assert.match(differences(changed, shipped, "shipped").join("\n"), /agent_ping\(readings,extra\) differs from shipped agent_ping\(readings\)/);
  assert.match(differences(changed, contract.defs, "contract.json").join("\n"), /agent_ping/);
  const added = exported(`${stubSource}\nexport def extra_def() {\n}\n`);
  assert.ok(Object.keys(added).some((name) => !(name in shipped)), "an extra def is told apart from the shipped set");
});

// ---- no test factory loads the shipped flows -----------------------------------

const here = dirname(fileURLToPath(import.meta.url));
const tests = readdirSync(here).filter((name) => name.endsWith(".mjs"));
const read = (name) => readFileSync(join(here, name), "utf8");

// A file with no code comments, so a rule is not satisfied (or broken) by prose.
const code = (name) => read(name).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

// What starts a factory: the control plane's start(), or the shared harness.
const startsFactory = (source) => /from "\.\.\/server\/main\.mjs"|import\("\.\.\/server\/main\.mjs"\)/.test(source);
const usesHarness = (source) => /from "\.\/harness\.mjs"/.test(source);

// Files that read the shipped flows or the control plane's source without running a factory on them.
const NO_FACTORY = {
  "architecture.test.mjs": "reads server/main.mjs as text, to check its imports",
  "flows-location.test.mjs": "names server/main.mjs in a string, to check a path rule",
};
// `init` copies the shipped flows; a file that calls it starts no factory on them,
// or replaces them with the stub set straight after.
const INIT_ONLY = {
  "workflows.test.mjs": "checks what init copies into a fresh directory and starts no factory on it",
  "stub-flows.mjs": "installs the stub set right after init",
};
// Files that run the shipped flows by themselves, as flow tests in JS, without a factory.
const SHIPPED_FLOWS_WITHOUT_FACTORY = {
  "build-flow.test.mjs": "runs Build's verify step and prompt under jaiph test, in a scratch workspace",
  "import-flows.test.mjs": "runs the import flows under jaiph test against a fake tracker",
};
// Files that read shipped flow source as text, in a test that runs nothing.
const READS_SHIPPED_SOURCE = {
  "assistant.test.mjs": "one static check of the ask def's source, which no run can show",
};

test("the harness sets every factory up on the stub flows, and nothing else", () => {
  const harness = code("harness.mjs");
  assert.match(harness, /initStubRepository\(/, "the harness creates its repository with initStubRepository");
  assert.match(harness, /FACTORY_SHIPPED_FLOWS:\s*stubFlows\b/, "the fallback is the stub set");
  assert.doesNotMatch(harness, /\binitRepository\b/, "the harness does not call init directly");
});

const stubbed = (source) => /stub-flows\.mjs/.test(source) && /\b(initStubRepository|installStubFlows)\(/.test(source);

test("a test that imports the harness starts its factory with useFactory, or sets its own repository up with the stub set", () => {
  for (const name of tests.filter((file) => usesHarness(read(file)))) {
    const source = code(name);
    assert.ok(/\buseFactory\(/.test(source) || stubbed(source), `${name} imports the harness but neither calls useFactory() nor installs the stub flows`);
  }
});

test("a test that starts its own factory sets its repository up through the stub set", () => {
  for (const name of tests) {
    const source = code(name);
    if (!startsFactory(source) || name in NO_FACTORY || name === "harness.mjs") continue;
    assert.ok(stubbed(source) || /\buseFactory\(/.test(source), `${name} starts a factory without the stub flows`);
  }
});

test("only the stub set is ever called init's result, and no test calls init for a factory", () => {
  for (const name of tests) {
    if (name in INIT_ONLY || name === "stub-flows.test.mjs") continue;
    assert.doesNotMatch(code(name), /\binitRepository\b/, `${name} uses initRepository: use initStubRepository from ./stub-flows.mjs`);
  }
  assert.match(code("stub-flows.mjs"), /initRepository\(repo, options\);\n\s*installStubFlows\(repo\)/);
});

test("no test points a factory's fallback at, or copies, the shipped flows", () => {
  for (const name of tests) {
    if (name === "stub-flows.test.mjs") continue;
    const source = code(name);
    for (const [, value] of source.matchAll(/FACTORY_SHIPPED_FLOWS["']?\s*[:=]\s*([^,}\n]+)/g)) {
      assert.match(value.trim(), /^stubFlows\b/, `${name} points the fallback at ${value.trim()}, not the stub set`);
    }
    if (name in SHIPPED_FLOWS_WITHOUT_FACTORY) {
      assert.ok(!startsFactory(source) && !usesHarness(source), `${name} reads the shipped flows and also starts a factory`);
      continue;
    }
    // A file that starts a factory never reads the shipped flows directory or its factory.jh.
    if ((startsFactory(source) || usesHarness(source)) && !(name in READS_SHIPPED_SOURCE)) {
      assert.doesNotMatch(source, /join\(home, "flows"|new URL\("\.\.\/flows\//, `${name} starts a factory and reads the shipped flows directory`);
    }
  }
});
