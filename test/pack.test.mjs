// What `npm install -g @jaiph/factory` receives. The allowlist is the files
// the package is allowed to ship, including factory.config.json, which init
// and a repository with no factory.json both read. It is not copied from
// package.json: a files entry that drops factory.config.json fails here.
// Flow tests (*.test.jh) stay in the package; unit tests and fixtures do not.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const ROOTS = ["bin", "server", "web", "flows", "docker", "demo", "skills", "scorers", "docs"];
const FILES = [
  "contract.json",
  "LICENSE",
  "NOTICE",
  "THIRD-PARTY.md",
  "README.md",
  "factory.config.json",
  "package.json",
  "npm-shrinkwrap.json",
  "release/keys.json",
];

function walk(dir, out) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".git" || name === ".DS_Store" || name === ".npmignore" || name === ".gitignore") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name === "fixtures") continue;
      walk(path, out);
    } else {
      const rel = relative(root, path).split(sep).join("/");
      if (rel.endsWith(".test.mjs")) continue;
      out.push(rel);
    }
  }
}

function flowTests() {
  const files = [];
  for (const name of readdirSync(join(root, "flows"), { recursive: true })) {
    if (name.endsWith(".test.jh")) files.push(`flows/${name.split(sep).join("/")}`);
  }
  return files.sort();
}

function allowlist() {
  const files = [...FILES];
  for (const dir of ROOTS) walk(join(root, dir), files);
  return files.sort();
}

test("npm pack ships the allowlist, including factory.config.json and flow tests, and not unit tests or fixtures", () => {
  const declared = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).files;
  assert.ok(declared.includes("factory.config.json"), "package.json files ships factory.config.json");
  for (const entry of ["bin/", "server/", "web/", "flows/", "docker/", "demo/", "skills/", "scorers/", "contract.json", "LICENSE", "NOTICE", "THIRD-PARTY.md", "README.md", "docs/"]) {
    assert.ok(declared.includes(entry), `package.json files is missing ${entry}`);
  }
  assert.ok(!declared.some((entry) => entry === "test/" || entry.startsWith(".github") || entry.startsWith(".jaiph")));

  const packed = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: root, encoding: "utf8" }));
  const listing = (Array.isArray(packed) ? packed[0] : packed).files.map((file) => file.path).sort();
  assert.ok(listing.includes("factory.config.json"), "the tarball contains factory.config.json");
  const expectedFlowTests = flowTests();
  assert.ok(expectedFlowTests.length > 0, "flows/ has *.test.jh files");
  for (const file of expectedFlowTests) assert.ok(listing.includes(file), `the tarball contains ${file}`);
  assert.deepEqual(listing.filter((path) => path.endsWith(".test.mjs")), []);
  assert.deepEqual(listing.filter((path) => path.split("/").includes("fixtures")), []);
  assert.deepEqual(listing.filter((path) => path.startsWith("test/") || path.startsWith(".github/") || path.startsWith(".jaiph/") || path === "CHANGELOG.md"), []);
  assert.deepEqual(listing, allowlist());
});
