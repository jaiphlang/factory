// flows/ is a recipe: factory.jh wires the contract, one file per stage, and
// the host work lives in the host files. The test recipe runs the command
// the factory passes in; it does not copy that command. Script names are
// unique across the tree: jaiph 0.16 writes same-named scripts to one file.

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const flows = join(root, "flows");
const read = (path) => readFileSync(join(root, path), "utf8");

const STEPS = ["triage.jh", "build.jh", "check.jh", "review.jh", "land.jh", "ship.jh"];
const SCHEDULES = ["security_audit.jh", "docs_parity.jh", "improvement_audit.jh", "chaos.jh", "github_issues.jh"];
const HOST = ["sync.jh", "revert.jh", "pull_into.jh", "save_files.jh", "capacity.jh"];
const SUPPORT = ["doctor.jh", "assistant.jh", "flow_edit.jh", "sync_resolve.jh", "runtime.jh"];
const LIB = ["tests.jh", "agents.jh", "usage.jh", "git.jh", "common.jh", "prompts.jh"];
const GONE = ["triage.jh", "build.jh", "merge.jh", "check_step.jh", "host.jh", "ship.jh", "agents.jh", "audits.jh", "chaos.jh", "doctor.jh", "assistant.jh", "usage.jh", "github_issues.jh", "flow_edit.jh", "sync_resolve.jh", "batch.jh"];

function defs(source) {
  const out = [];
  const re = /^export def (\w+)\([^)]*\) \{/gm;
  let match;
  while ((match = re.exec(source))) {
    let i = match.index + match[0].length;
    let depth = 1;
    while (i < source.length && depth > 0) {
      const ch = source[i];
      if (ch === "{") depth += 1;
      else if (ch === "}") depth -= 1;
      i += 1;
    }
    out.push([match[1], source.slice(match.index + match[0].length, i - 1)]);
  }
  return out;
}

function flowFiles(dir, prefix = "") {
  const out = [];
  for (const name of readdirSync(dir)) {
    const rel = prefix ? `${prefix}/${name}` : name;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...flowFiles(path, rel));
    else if (name.endsWith(".jh")) out.push(rel);
  }
  return out;
}

test("the recipe is one file per stage, and the old flat names are gone", () => {
  for (const name of STEPS) assert.ok(existsSync(join(flows, "steps", name)), name);
  for (const name of SCHEDULES) assert.ok(existsSync(join(flows, "schedules", name)), name);
  for (const name of HOST) assert.ok(existsSync(join(flows, "host", name)), name);
  for (const name of SUPPORT) assert.ok(existsSync(join(flows, "support", name)), name);
  for (const name of LIB) assert.ok(existsSync(join(flows, "lib", name)), name);
  for (const name of GONE) assert.equal(existsSync(join(flows, name)), false, name);
  const top = readdirSync(flows).filter((name) => name.endsWith(".jh"));
  assert.deepEqual(top, ["factory.jh"]);
});

test("factory.jh only wires the contract: no scripts, one call each", () => {
  const source = read("flows/factory.jh");
  assert.doesNotMatch(source, /^(export )?script /m);
  const bodies = defs(source);
  assert.ok(bodies.length >= 28, "every contract def stays exported");
  for (const [name, body] of bodies) {
    const returns = body.match(/\breturn\b/g) ?? [];
    if (name === "main") {
      assert.equal(returns.length, 0, name);
      continue;
    }
    assert.equal(returns.length, 1, name);
    assert.match(body, /return [\w.]+\(/, `${name} calls its file`);
  }
  assert.match(source, /^# Pulls into your checkout\.$/m);
});

test("README names every file, the host work, and the customisation points", () => {
  const readme = read("flows/README.md");
  for (const name of [...STEPS, ...SCHEDULES, ...HOST, ...SUPPORT, ...LIB]) {
    assert.match(readme, new RegExp(name.replaceAll(".", "\\.")), name);
  }
  assert.match(readme, /\[host\]/);
  for (const point of ["lib/tests.jh", "lib/agents.jh", "steps/ship.jh", "schedules/"]) {
    assert.match(readme, new RegExp(point.replaceAll(".", "\\.")));
  }
});

test("host work is called from land, ship or host, and the test recipe runs the given command", () => {
  const source = read("flows/factory.jh");
  const bodies = Object.fromEntries(defs(source));
  const calls = {
    sync: "sync_flow.sync",
    land: "land_step.land",
    land_merge: "land_step.land_merge",
    revert: "revert_flow.revert",
    pull_into: "pull_flow.pull_into",
    ship: "ship_flow.run",
    save_files: "save_flow.save_files",
    capacity: "capacity_flow.read",
    import_github_issues: "github.import_issues",
    comment_github_issue: "github.comment_issue",
  };
  for (const [name, call] of Object.entries(calls)) {
    assert.match(bodies[name], new RegExp(`return ${call.replaceAll(".", "\\.")}\\(`), name);
  }
  for (const file of ["steps/land.jh", "steps/ship.jh", "host/sync.jh", "host/revert.jh", "host/pull_into.jh", "host/save_files.jh", "host/capacity.jh"]) {
    assert.match(source, new RegExp(`import "\\./${file.replaceAll(".", "\\.")}"`));
  }
  // The GitHub import holds the tracker token, so it runs on the host worker.
  // The recipe keeps it with the other schedules and marks it [host].
  assert.match(source, /import "\.\/schedules\/github_issues\.jh"/);
  assert.match(read("flows/README.md"), /schedules\/github_issues\.jh[\s\S]*\[host\]/);

  const recipe = read("flows/lib/tests.jh");
  assert.match(recipe, /bash -c "\$2"/);
  assert.doesNotMatch(recipe, /echo "no-op"/);
  assert.doesNotMatch(recipe, /npm test/);
});

test("a nested flow names the workflows root, not its own directory", () => {
  const source = read("flows/support/flow_edit.jh");
  const body = Object.fromEntries(defs(source));
  assert.match(body.flows_dir, /repo_relative\("\$\{module\.dir\}\/\.\."\)/);
  assert.match(body.run, /const flows = flows_dir\(\)/);
  assert.match(body.run, /Workflows directory \(in the task directory\): \$\{flows\}/);
  for (const rel of flowFiles(flows)) {
    if (!rel.includes("/")) continue;
    const text = readFileSync(join(flows, rel), "utf8");
    assert.doesNotMatch(text, /repo_relative\("\$\{module\.dir\}"\)/, rel);
  }
});

test("script names are unique across flows/", () => {
  const seen = new Map();
  for (const rel of flowFiles(flows)) {
    const text = readFileSync(join(flows, rel), "utf8");
    for (const match of text.matchAll(/^(?:export )?script (\w+) /gm)) {
      const name = match[1];
      assert.equal(seen.has(name), false, `${name} is in ${seen.get(name)} and ${rel}`);
      seen.set(name, rel);
    }
  }
  assert.ok(seen.size > 10, "the scan saw the scripts");
});
