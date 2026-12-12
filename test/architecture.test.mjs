// The rules that keep this code easy to change, enforced. Understanding one
// file should need only that file and the public entries of what it
// imports. See AGENT.md and docs/architecture.md.

import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MAX_LINES = 400;
const MAX_IMPORTS = 8;
// A file may exceed the import cap only with a reason.
const IMPORT_EXCEPTIONS = {
  "web/views/index.js": "the registry of pages: one import per page, nothing else",
  "server/factory/topics.mjs": "the registry of the factory's topics: one import per topic, nothing else",
  "server/workspace/index.mjs": "the package's only public entry: one re-export per file, nothing else",
};
// Lower layers never import higher ones.
const LAYERS = [
  ["server/core/", 0], ["server/ledger/", 1], ["server/migrations/", 1], ["server/workspace/", 1], ["server/workers/", 1],
  ["server/factory/", 2], ["server/http/", 3], ["server/boot.mjs", 3], ["server/main.mjs", 4],
  ["web/lib/", 0], ["web/views/", 1], ["web/app.js", 2], ["web/theme.js", 0], ["web/design-preview.js", 0],
];
// Packages reached only through their index.mjs.
const PACKAGES = ["server/ledger/", "server/migrations/", "server/workspace/", "server/workers/", "server/factory/", "server/http/"];
// What each package may reach, besides itself and core.
const MAY_IMPORT = {
  "server/core/": [],
  "server/ledger/": [],
  "server/migrations/": [],
  "server/workspace/": [],
  "server/workers/": [],
  "server/factory/": ["server/workers/", "server/workspace/"],
  "server/http/": ["server/ledger/", "server/workspace/"],
};
// The only web files the server may load, and which packages may: pure leaves
// that import nothing, so the browser and the server run the same code.
const SHARED = {
  "web/lib/fuzzy.js": ["server/ledger/"],
  "web/lib/settle-fold.js": ["server/http/"],
};

function walk(dir, out = []) {
  for (const name of readdirSync(join(root, dir)).sort()) {
    const path = `${dir}/${name}`;
    if (name === "vendor" || name === "node_modules") continue;
    if (statSync(join(root, path)).isDirectory()) walk(path, out);
    else out.push(path);
  }
  return out;
}

const sources = [...walk("server"), ...walk("web")].filter((path) => /\.(mjs|js)$/.test(path) && !path.endsWith(".test.mjs"));
const imports = new Map(sources.map((path) => {
  const text = readFileSync(join(root, path), "utf8");
  const found = [...text.matchAll(/^\s*(?:import|export)\s[^;]*?from\s+"([^"]+)"/gm)].map((match) => match[1]);
  return [path, { all: found, local: found.filter((spec) => spec.startsWith(".")).map((spec) => relative(root, resolve(root, dirname(path), spec))) }];
}));
const layerOf = (path) => LAYERS.find(([prefix]) => path.startsWith(prefix))?.[1];
const packageOf = (path) => Object.keys(MAY_IMPORT).find((prefix) => path.startsWith(prefix));

test("server/main.mjs has no import-cap exception", () => {
  assert.equal(Object.hasOwn(IMPORT_EXCEPTIONS, "server/main.mjs"), false);
});

test("every source file is small and imports little", () => {
  for (const path of sources) {
    const lines = readFileSync(join(root, path), "utf8").split("\n").length;
    assert.ok(lines <= MAX_LINES, `${path} has ${lines} lines; the cap is ${MAX_LINES}. Split it.`);
    const count = imports.get(path).all.length;
    if (!(path in IMPORT_EXCEPTIONS)) assert.ok(count <= MAX_IMPORTS, `${path} has ${count} imports; the cap is ${MAX_IMPORTS}.`);
  }
});

test("imports point downward through the layers, through public entries", () => {
  for (const [path, { local }] of imports) {
    assert.notEqual(layerOf(path), undefined, `${path} is not in a known layer; add it to LAYERS and docs/architecture.md`);
    for (const target of local) {
      assert.ok(existsSync(join(root, target)), `${path} imports ${target}, which does not exist`);
      if (!sources.includes(target)) continue;
      assert.ok(layerOf(target) <= layerOf(path), `${path} (layer ${layerOf(path)}) imports ${target} (layer ${layerOf(target)})`);
      if (path.startsWith("server/") && target.startsWith("web/")) {
        assert.ok(SHARED[target]?.includes(packageOf(path)), `${path} imports ${target}; the server may load only the web files in SHARED`);
        continue;
      }
      const from = packageOf(path);
      const to = packageOf(target);
      if (!from || !to || from === to || to === "server/core/") continue;
      assert.ok(MAY_IMPORT[from].includes(to), `${from} may not import ${to} (${path} imports ${target})`);
      if (PACKAGES.includes(to)) assert.equal(target, `${to}index.mjs`, `${path} reaches into ${to}; import its index.mjs`);
    }
  }
  for (const file of Object.keys(SHARED)) assert.deepEqual(imports.get(file).all, [], `${file} is shared with the server, so it imports nothing`);
  const main = imports.get("server/main.mjs").local;
  for (const target of main) {
    const to = packageOf(target);
    if (to && PACKAGES.includes(to)) assert.equal(target, `${to}index.mjs`, `main.mjs reaches into ${to}`);
  }
});

// The rules that decide what starts and what waits live in the scheduler.
const SCHEDULER_PARTS = (path) => path === "server/factory/scheduler.mjs" || path.startsWith("server/factory/schedule/");
// What the tick and the topics may take from schedule/ besides the scheduler: the
// state reader and the lane's status text, neither of which decides anything.
const SCHEDULE_PUBLIC = ["server/factory/schedule/state.mjs", "server/factory/schedule/lane.mjs"];
const RULE_NAMES = ["pickNext", "findOverlap", "planPaths", "laneHeld", "afterBlocker", "chainBlock", "closesCycle"];

test("only the scheduler reads the slot, lane, overlap and after rules", () => {
  assert.ok(existsSync(join(root, "server/factory/scheduler.mjs")));
  assert.ok(readFileSync(join(root, "server/factory/scheduler.mjs"), "utf8").split("\n").length <= MAX_LINES, "scheduler.mjs is under the line cap");
  for (const path of sources) {
    if (SCHEDULER_PARTS(path)) continue;
    for (const target of imports.get(path).local) {
      if (target.startsWith("server/factory/schedule/")) assert.ok(SCHEDULE_PUBLIC.includes(target), `${path} imports ${target}: only scheduler.mjs reads the scheduling rules`);
    }
    const text = readFileSync(join(root, path), "utf8");
    for (const name of RULE_NAMES) assert.equal(new RegExp(`\\b${name}\\b`).test(text), false, `${path} mentions ${name}, a scheduling rule that belongs to scheduler.mjs`);
  }
});

test("there are no import cycles", () => {
  const state = new Map();
  const visit = (path, trail) => {
    if (state.get(path) === "done") return;
    assert.notEqual(state.get(path), "open", `import cycle: ${[...trail, path].join(" -> ")}`);
    state.set(path, "open");
    for (const target of imports.get(path)?.local ?? []) if (imports.has(target)) visit(target, [...trail, path]);
    state.set(path, "done");
  };
  for (const path of sources) visit(path, []);
});

// Docs pages allowed past 200 lines, each with the reason.
const LONG_PAGES = new Map([
  ["docs/server-setup.md", "a tutorial is one path from start to finish, and its scripts are copied whole"],
]);

test("each docs page is one topic, summary first, with links that resolve", () => {
  const pages = readdirSync(join(root, "docs")).filter((name) => name.endsWith(".md"));
  assert.ok(pages.includes("architecture.md"));
  for (const name of [...pages.map((page) => `docs/${page}`), "README.md", "AGENT.md", "SECURITY.md", "CONTRIBUTING.md", "CHANGELOG.md"]) {
    const text = readFileSync(join(root, name), "utf8");
    const lines = text.split("\n");
    assert.match(lines[0], /^# \S/, `${name} starts with a title`);
    if (name.startsWith("docs/")) {
      if (!LONG_PAGES.has(name)) assert.ok(lines.length <= 200, `${name} has ${lines.length} lines; split it by topic`);
      assert.match(lines[2] ?? "", /^\*\*Summary\.\*\* \S/, `${name} opens with a **Summary.** paragraph`);
    }
    for (const [, target] of text.matchAll(/\]\((?!https?:|#|mailto:)([^)#\s]+)/g)) {
      assert.ok(existsSync(resolve(root, dirname(name), target)), `${name} links to ${target}, which does not exist`);
    }
  }
});

test("CHANGELOG.md starts at 0.1.0 with a stable version heading", () => {
  const text = readFileSync(join(root, "CHANGELOG.md"), "utf8");
  assert.match(text, /^## \[0\.1\.0\] - \d{4}-\d{2}-\d{2}$/m);
});
