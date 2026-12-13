// This repository's factory serves the workflows its factory.json names
// ("flows": the shipped flows/ themselves), so there is one copy. These
// checks keep that copy loadable by the control plane and by the Jaiph
// release in the worker image.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

const settings = JSON.parse(readFileSync(new URL("../.jaiph/factory/factory.json", import.meta.url), "utf8"));
const served = new URL(`../${settings.flows ?? ".jaiph/factory/flows"}/`, import.meta.url);
const { defs: contract, optional, ...rest } = JSON.parse(readFileSync(new URL("../contract.json", import.meta.url), "utf8"));

test("this repository serves the shipped flows/ as its workflows", () => {
  assert.equal(settings.flows, "flows");
});

test("the served workflows take the parameters the control plane sends", () => {
  const source = readFileSync(new URL("factory.jh", served), "utf8");
  const exported = Object.fromEntries([...source.matchAll(/^export def (\w+)\(([^)]*)\)/gm)]
    .map(([, name, params]) => [name, params.split(",").map((param) => param.trim()).filter(Boolean)]));
  for (const [name, params] of Object.entries(contract)) {
    assert.deepEqual(exported[name], params, `factory.jh def ${name} differs from contract.json`);
  }
  // The shipped flows have the optional defs too, so every feature works.
  // capacity_quota is the exception until the shipped flows adopt it (the two-step rule).
  for (const [name, params] of Object.entries(optional)) {
    if (name === "capacity_quota" && !(name in exported)) continue;
    assert.deepEqual(exported[name], params, `factory.jh optional def ${name} differs from contract.json`);
  }
});

// Jaiph 0.16.0, in the worker image, writes every script of the module graph
// to one directory under its bare name, so two workflow files with a script
// of the same name run whichever was written last. This picked the wrong
// `field` for agents.jh and lost the chosen agent.
test("no two workflow files define a script of the same name", () => {
  const owners = new Map();
  for (const name of readdirSync(served, { recursive: true }).filter((file) => file.endsWith(".jh") && !file.endsWith(".test.jh"))) {
    for (const [, script] of readFileSync(new URL(name, served), "utf8").matchAll(/^(?:export )?script (\w+)/gm)) {
      assert.equal(owners.get(script), undefined, `script ${script} is defined in both ${owners.get(script)} and ${name}`);
      owners.set(script, name);
    }
  }
});

test("the contract is the stages plus what the factory needs, with only capacity_quota, ask and doctor optional", () => {
  assert.deepEqual(Object.keys(contract), ["triage", "build", "rewire", "review", "integrate", "ship", "sync", "undo", "save_files", "capacity", "selfcheck", "agent_ping"]);
  assert.deepEqual(Object.keys(optional), ["capacity_quota", "ask", "doctor"]);
  assert.equal(rest.retired, undefined, "no retired section");
  assert.deepEqual(contract.integrate, ["ids", "patches", "plans", "base_sha", "tier", "effort", "readings"]);
  assert.deepEqual(contract.review, ["id", "title", "plan", "patch", "base_sha", "tests", "tier", "effort", "readings"]);
  for (const old of ["review_patch", "check_patch", "review_merge", "edit_flows", "revert", "pull_into", "land", "land_merge", "resolve_sync", "check_batch"]) {
    assert.equal(contract[old] ?? optional[old], undefined, `${old} is not a contract def`);
  }
});

// Optional result fields are read only from defs the control plane calls.
test("the optional result fields belong to defs in the contract", () => {
  const { optional_results: results } = JSON.parse(readFileSync(new URL("../contract.json", import.meta.url), "utf8"));
  for (const [name, fields] of Object.entries(results)) {
    assert.ok(name in contract || name in optional, `optional_results names ${name}, which the control plane does not call`);
    assert.ok(fields.length > 0 && fields.every((field) => typeof field === "string"), name);
  }
});
