// This repository runs its own factory from .jaiph/factory/flows, a copy
// adapted from flows/. A change issue may change the control plane and
// flows/ but never .jaiph/, so the copy can fall behind the contract the
// control plane calls. This catches that before the running factory does.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

const contract = JSON.parse(readFileSync(new URL("../contract.json", import.meta.url), "utf8")).defs;
const source = readFileSync(new URL("../.jaiph/factory/flows/factory.jh", import.meta.url), "utf8");

test("the repository's own workflows take the parameters the control plane sends", () => {
  const exported = Object.fromEntries([...source.matchAll(/^export def (\w+)\(([^)]*)\)/gm)]
    .map(([, name, params]) => [name, params.split(",").map((param) => param.trim()).filter(Boolean)]));
  for (const [name, params] of Object.entries(contract)) {
    assert.deepEqual(exported[name], params, `.jaiph/factory/flows/factory.jh def ${name} differs from contract.json; port the change from flows/`);
  }
});

// Jaiph 0.16.0, in the worker image, writes every script of the module graph
// to one directory under its bare name, so two workflow files with a script
// of the same name run whichever was written last. This picked the wrong
// `field` for agents.jh and lost the chosen agent.
test("no two workflow files define a script of the same name", () => {
  for (const dir of ["../flows", "../.jaiph/factory/flows"]) {
    const root = new URL(`${dir}/`, import.meta.url);
    const owners = new Map();
    for (const name of readdirSync(root, { recursive: true }).filter((file) => file.endsWith(".jh") && !file.endsWith(".test.jh"))) {
      for (const [, script] of readFileSync(new URL(name, root), "utf8").matchAll(/^(?:export )?script (\w+)/gm)) {
        assert.equal(owners.get(script), undefined, `script ${script} is defined in both ${owners.get(script)} and ${name} under ${dir.slice(3)}`);
        owners.set(script, name);
      }
    }
  }
});

// A change issue updates the shipped flows/ but cannot touch .jaiph/, so a
// new field an agent is asked to return (the reviewer's highlights, triage's
// tier) never reached this repository's copy. Every field a shipped prompt
// returns must also be returned by the copy; the copy may add its own.
test("the repository's own workflows return every field the shipped ones do", () => {
  const fields = (text) => new Set([...text.matchAll(/returns "\{([^}]*)\}"/g)]
    .flatMap(([, body]) => [...body.matchAll(/(\w+)\s*:/g)].map(([, name]) => name)));
  const shipped = new URL("../flows/", import.meta.url);
  const own = new URL("../.jaiph/factory/flows/", import.meta.url);
  for (const name of readdirSync(shipped, { recursive: true }).filter((file) => file.endsWith(".jh"))) {
    const theirs = fields(readFileSync(new URL(name, shipped), "utf8"));
    let mine;
    try {
      mine = fields(readFileSync(new URL(name, own), "utf8"));
    } catch {
      continue;
    }
    const missing = [...theirs].filter((field) => !mine.has(field));
    assert.deepEqual(missing, [], `.jaiph/factory/flows/${name} does not return ${missing.join(", ")}; port the change from flows/${name}`);
  }
});
