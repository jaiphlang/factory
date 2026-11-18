// This repository runs its own factory from .jaiph/factory/flows, a copy
// adapted from flows/. A change issue may change the control plane and
// flows/ but never .jaiph/, so the copy can fall behind the contract the
// control plane calls. This catches that before the running factory does.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
