// Selects the tests a Build can affect, so the full check runs once, in
// Check. The workflows run this file as a program (it imports only Node):
//   node affected-tests.mjs <kind|reason|run> <repo>
// `kind` prints affected, full, or invalid. `reason` prints one line for
// the run log. `run` prints each chosen test and its reason, then runs
// them, and exits with their status.
//
// A full-check slot (check-slots.mjs, max_parallel_checks, I-0269) is not
// taken here. Build calls that program only when this selection is not
// trusted. I-0253's parallelism inside one full check, if it lands, belongs
// in the command check-slots runs and must use FACTORY_CHECK_CPUS, not a
// second copy of the slot limit. This file does not change that command.
//
// Trusted selection:
//   a changed test file runs itself
//   a test that imports a changed module, directly or through other files,
//     runs (static import scan of test/*.test.mjs and server/**/*.test.mjs)
//   a change under flows/ or contract.json runs `jaiph test flows`
//   a docs-only change runs the docs tests
//   a change under .jaiph/ runs nothing: Build serves ordinary issues only,
//     and the factory refuses their patches that touch .jaiph/
// Not trusted, so the full check runs, with the reason logged:
//   package.json or a lockfile changed
//   test/harness.mjs or another test helper changed
//   code changed and no test was selected

import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";

const LOCKS = new Set(["package.json", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb"]);
const FLOW_DIRS = ["flows", ".jaiph/factory/flows"];
const importsOf = new Map();

function relPath(root, file) {
  const out = relative(root, file);
  if (!out || out.startsWith("..") || isAbsolute(out)) return null;
  return out.split(sep).join("/");
}

function normalize(file) {
  const path = String(file ?? "").replaceAll("\\", "/").replace(/^\.\//, "");
  if (!path || path.split("/").includes("..")) return "";
  return path;
}

function strip(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

function bare(prefix) {
  return String(prefix).replace(/\/+$/, "");
}

function isDocs(file, prefixes) {
  return prefixes.some((prefix) => {
    const name = bare(prefix);
    return Boolean(name) && (file === name || file.startsWith(`${name}/`));
  });
}

function mentionsDocs(source, prefixes) {
  return prefixes.some((prefix) => {
    const name = bare(prefix);
    if (!name) return false;
    return source.includes(`${name}/`) || source.includes(`"${name}"`) || source.includes(`'${name}'`) || source.includes(`\`${name}\``);
  });
}

function isHelper(file) {
  const base = file.split("/").pop();
  if (base === "harness.mjs" || base === "harness.js" || base === "harness.cjs") return true;
  return file.startsWith("test/") && !file.endsWith(".test.mjs");
}

function isFlow(file, flowsRel) {
  if (file === "contract.json") return true;
  const dirs = [...FLOW_DIRS];
  const named = bare(flowsRel ?? "");
  if (named) dirs.push(named);
  return dirs.some((dir) => file === dir || file.startsWith(`${dir}/`));
}

function walk(dir, found) {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".git") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, found);
    else if (name.endsWith(".test.mjs")) found.push(path);
  }
}

function testFiles(root) {
  const found = [];
  const top = join(root, "test");
  if (existsSync(top)) {
    for (const name of readdirSync(top)) if (name.endsWith(".test.mjs")) found.push(join(top, name));
  }
  walk(join(root, "server"), found);
  return found.sort();
}

function resolveSpec(root, fromAbs, spec) {
  if (!spec.startsWith(".")) return null;
  const raw = join(dirname(fromAbs), spec);
  const candidates = [raw];
  if (!/\.(mjs|js|cjs|json)$/.test(spec)) candidates.push(`${raw}.mjs`, `${raw}.js`, join(raw, "index.mjs"), join(raw, "index.js"));
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return relPath(root, candidate);
  }
  return relPath(root, raw);
}

function directImports(root, abs) {
  if (importsOf.has(abs)) return importsOf.get(abs);
  let text = "";
  try {
    if (existsSync(abs) && statSync(abs).isFile() && /\.(mjs|js|cjs)$/.test(abs)) text = readFileSync(abs, "utf8");
  } catch {
    text = "";
  }
  const code = strip(text);
  const specs = new Set();
  for (const match of code.matchAll(/\bfrom\s*["'](\.[^"']+)["']/g)) specs.add(match[1]);
  for (const match of code.matchAll(/\bimport\s*["'](\.[^"']+)["']/g)) specs.add(match[1]);
  const out = [];
  for (const spec of specs) {
    const resolved = resolveSpec(root, abs, spec);
    if (resolved) out.push(resolved);
  }
  importsOf.set(abs, out);
  return out;
}

// direct: files the test imports itself. parent: the first hop toward a
// file reached only through another file.
function graph(root, testAbs) {
  const direct = new Set(directImports(root, testAbs));
  const parent = new Map();
  const seen = new Set(direct);
  const queue = [...direct];
  while (queue.length) {
    const current = queue.shift();
    for (const next of directImports(root, join(root, current))) {
      if (seen.has(next)) continue;
      seen.add(next);
      parent.set(next, parent.get(current) || current);
      queue.push(next);
    }
  }
  return { direct, seen, parent };
}

function reasonFor(root, testAbs, changed) {
  const rel = relPath(root, testAbs);
  if (rel && changed.has(rel)) return "changed test file";
  const { direct, seen, parent } = graph(root, testAbs);
  const hit = [...changed].filter((file) => seen.has(file)).sort();
  if (hit.length === 0) return "";
  const path = hit[0];
  if (direct.has(path)) return `imports ${path}`;
  const hop = parent.get(path);
  return hop ? `imports ${path} through ${hop}` : `imports ${path}`;
}

function docsTests(root, prefixes) {
  const tests = [];
  for (const abs of testFiles(root)) {
    let text = "";
    try {
      text = strip(readFileSync(abs, "utf8"));
    } catch {
      continue;
    }
    if (!mentionsDocs(text, prefixes)) continue;
    const file = relPath(root, abs);
    if (file) tests.push({ file, reason: "docs test" });
  }
  return tests;
}

// Build is never a workflow edit (that is rewire), and the control plane
// refuses an ordinary issue's patch that touches .jaiph/ (forbiddenForChange
// in server/core/patch.mjs, in any letter case), so testing it only delays
// the refusal.
function refusedPaths(changed) {
  const fold = (file) => file.normalize("NFKC").toLowerCase();
  return changed.filter((file) => fold(file) === ".jaiph" || fold(file).startsWith(".jaiph/"));
}

function full(reason) {
  return { mode: "full", reason, tests: [], flows: "" };
}

// `files` are repo-relative paths. `options.docsPaths` is factory.json's
// docs_paths; `options.flowsRel` is its flows directory, added to flows/.
export function select(root, files, options = {}) {
  const changed = [...new Set(files.map(normalize).filter(Boolean))].sort();
  const docsPaths = String(options.docsPaths ?? "README.md docs/").split(/\s+/).filter(Boolean);
  const flowsRel = options.flowsRel ?? "";
  if (changed.length === 0) return full("no changed files");
  const refused = refusedPaths(changed);
  if (refused.length) return { mode: "affected", reason: "", tests: [], flows: "", refused: `${refused.join(", ")} changed` };
  const locks = changed.filter((file) => LOCKS.has(file.split("/").pop()));
  if (locks.length) return full(`${locks.join(", ")} changed`);
  const helpers = changed.filter(isHelper);
  if (helpers.length) return full(`${helpers.join(", ")} changed`);
  if (changed.every((file) => isDocs(file, docsPaths))) {
    const tests = docsTests(root, docsPaths);
    if (tests.length === 0) return full("docs-only change and no docs test was found");
    return { mode: "affected", reason: "", tests, flows: "" };
  }
  const tests = [];
  for (const abs of testFiles(root)) {
    const reason = reasonFor(root, abs, new Set(changed));
    const file = relPath(root, abs);
    if (reason && file) tests.push({ file, reason });
  }
  const flowFiles = changed.filter((file) => isFlow(file, flowsRel));
  const flows = flowFiles.length ? `${flowFiles.join(", ")} changed` : "";
  if (tests.length === 0 && !flows) return full("code changed and no test was selected");
  return { mode: "affected", reason: "", tests, flows, flowsDir: flows ? flowsDirOf(root, flowFiles, flowsRel) : "" };
}

// The workflows directory `jaiph test` runs on: the one a changed file is in,
// else (contract.json) the first that exists. An installation keeps them in
// .jaiph/factory/flows, this repository in flows/.
function flowsDirOf(root, flowFiles, flowsRel) {
  const dirs = [bare(flowsRel ?? ""), ...FLOW_DIRS].filter(Boolean);
  const present = dirs.filter((dir) => existsSync(join(root, dir)));
  return present.find((dir) => flowFiles.some((file) => file.startsWith(`${dir}/`))) ?? present[0] ?? "flows";
}

export function summary(decision) {
  if (decision.mode === "invalid") return decision.reason;
  if (decision.mode === "full") return `full check: ${decision.reason}`;
  if (decision.refused) return `affected: none (${decision.refused}; a Build's patch may not change .jaiph/, so the factory refuses it)`;
  const parts = decision.tests.map((item) => `${item.file} (${item.reason})`);
  if (decision.flows) parts.push(`jaiph test flows (${decision.flows})`);
  return `affected: ${parts.join("; ")}`;
}

export function reportLines(decision) {
  if (decision.refused) return [summary(decision)];
  const lines = decision.tests.map((item) => `affected: ${item.file} (${item.reason})`);
  if (decision.flows) lines.push(`affected: jaiph test flows (${decision.flows})`);
  return lines;
}

function readFactory(root) {
  const path = join(root, ".jaiph", "factory", "factory.json");
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return { __error: error.message };
  }
}

// Changed paths in the working tree against HEAD, including untracked
// files and both sides of a rename. A missing git history falls back.
export function changedFiles(root) {
  const run = (args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  const files = [];
  for (const line of run(["diff", "--name-status", "--find-renames", "HEAD"]).split("\n")) {
    if (!line) continue;
    const [code, ...rest] = line.split("\t");
    if (code.startsWith("R") || code.startsWith("C")) files.push(rest[0], rest[1]);
    else files.push(rest.join("\t"));
  }
  for (const line of run(["ls-files", "--others", "--exclude-standard"]).split("\n")) if (line) files.push(line);
  return files;
}

export function decide(root) {
  const raw = readFactory(root);
  if (raw.__error) return full(`factory.json could not be read: ${raw.__error}`);
  const setting = raw.build_check === undefined ? "affected" : String(raw.build_check).trim();
  if (setting !== "affected" && setting !== "full") {
    const shown = typeof raw.build_check === "string" ? raw.build_check.trim() || "empty" : typeof raw.build_check;
    return { mode: "invalid", reason: `build_check must be affected or full, not ${shown}`, tests: [], flows: "" };
  }
  if (setting === "full") return full("build_check is full");
  let files;
  try {
    files = changedFiles(root);
  } catch (error) {
    return full(`could not list changed files: ${error.message}`);
  }
  return select(root, files, {
    docsPaths: typeof raw.docs_paths === "string" ? raw.docs_paths : undefined,
    flowsRel: typeof raw.flows === "string" ? raw.flows : "",
  });
}

// Runs a command with its output shown as it comes, and kept when `keep`.
function runCommand(command, args, cwd, { keep = false } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, stdio: ["ignore", keep ? "pipe" : "inherit", "inherit"] });
    let output = "";
    child.stdout?.on("data", (chunk) => {
      process.stdout.write(chunk);
      output += chunk;
    });
    child.on("error", (error) => {
      process.stderr.write(`${command}: ${error.message}\n`);
      resolve({ code: 127, output });
    });
    child.on("exit", (code) => resolve({ code: code ?? 1, output }));
  });
}

// The test files node --test reports as failed: top-level "not ok" lines
// name the file.
export function failedFiles(output, files) {
  const failed = new Set();
  for (const line of String(output).split("\n")) {
    const match = /^not ok \d+ - (.+)$/.exec(line);
    if (!match) continue;
    const name = match[1].trim();
    const file = files.find((candidate) => name === candidate || name.endsWith(`/${candidate}`));
    if (file) failed.add(file);
  }
  return [...failed];
}

// Several builds share one machine, and end-to-end tests time out under that
// load. A file that failed is run again on its own; only a failure that
// repeats alone fails the Build, so a timing flake does not send the patch
// back for a repair it does not need. The full check still runs in Check.
async function runTests(root, files) {
  const first = await runCommand(process.execPath, ["--test", ...files], root, { keep: true });
  if (first.code === 0) return 0;
  const failed = failedFiles(first.output, files);
  if (failed.length === 0) return first.code;
  process.stdout.write(`\nrerunning alone, to tell a real failure from load: ${failed.join(", ")}\n`);
  const still = [];
  for (const file of failed) {
    const again = await runCommand(process.execPath, ["--test", file], root);
    if (again.code !== 0) still.push(file);
  }
  if (still.length) {
    process.stdout.write(`still failing alone: ${still.join(", ")}\n`);
    return 1;
  }
  process.stdout.write(`passed when run alone (failed only under load): ${failed.join(", ")}\n`);
  return 0;
}

async function runAffected(root, decision) {
  if (decision.mode !== "affected") {
    process.stdout.write(`${summary(decision)}\n`);
    return 1;
  }
  for (const line of reportLines(decision)) process.stdout.write(`${line}\n`);
  let code = 0;
  if (decision.tests.length) code = await runTests(root, decision.tests.map((item) => item.file));
  if (code === 0 && decision.flows) {
    const [command, ...prefix] = (process.env.FACTORY_JAIPH || "jaiph").split(" ").filter(Boolean);
    code = (await runCommand(command, [...prefix, "test", decision.flowsDir || "flows"], root)).code;
  }
  return code;
}

async function main() {
  const [cmd, root] = process.argv.slice(2);
  if (!root || !["kind", "reason", "run"].includes(cmd)) {
    process.stderr.write("usage: affected-tests.mjs <kind|reason|run> <repo>\n");
    return 2;
  }
  const decision = decide(root);
  if (cmd === "kind") {
    process.stdout.write(`${decision.mode}\n`);
    return 0;
  }
  if (cmd === "reason") {
    process.stdout.write(`${summary(decision)}\n`);
    return 0;
  }
  return runAffected(root, decision);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
