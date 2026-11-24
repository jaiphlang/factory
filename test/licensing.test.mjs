// Licensing stays honest: the root licence exists, every bundled skill says
// whose work it is, and every vendored file is listed in NOTICE.

import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(join(root, p), "utf8");
const dirs = (p) => readdirSync(join(root, p), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);

test("package.json is public with licence metadata", () => {
  const pkg = JSON.parse(read("package.json"));
  assert.equal(pkg.private, undefined);
  assert.equal(pkg.license, "Apache-2.0");
  for (const k of ["repository", "homepage", "engines"]) assert.ok(pkg[k], k);
  assert.match(read("LICENSE"), /Apache License\s+Version 2\.0/);
});

test("every bundled skill has a licence file or an own-work marker", () => {
  for (const name of dirs("skills")) {
    const has = (f) => existsSync(join(root, "skills", name, f));
    assert.ok(has("LICENSE") || has("OWN-WORK"), `skills/${name} needs LICENSE or OWN-WORK`);
  }
});

test("skill copies under .jaiph hold only files that skills/ has", () => {
  for (const name of dirs(".jaiph/factory/skills")) {
    const src = join(root, "skills", name);
    assert.ok(existsSync(src), `skills/${name} is missing`);
    for (const f of readdirSync(join(root, ".jaiph/factory/skills", name))) {
      assert.ok(existsSync(join(src, f)), `skills/${name}/${f} is missing`);
    }
  }
});

test("NOTICE and THIRD-PARTY.md list every vendored file", () => {
  const vendored = readdirSync(join(root, "web/vendor")).filter((f) => !f.endsWith(".LICENSE")).map((f) => `web/vendor/${f}`);
  for (const name of dirs("skills")) {
    if (existsSync(join(root, "skills", name, "LICENSE"))) vendored.push(`skills/${name}`);
  }
  assert.ok(vendored.length >= 2);
  const notice = read("NOTICE"), third = read("THIRD-PARTY.md");
  for (const v of vendored) {
    assert.ok(notice.includes(v), `NOTICE misses ${v}`);
    assert.ok(third.includes(v), `THIRD-PARTY.md misses ${v}`);
  }
});
