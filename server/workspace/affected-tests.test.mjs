// What Build runs: the tests a change can affect, and for the cases that are
// not trusted, nothing and one log line. Build never runs the full check;
// Integrate does, through run_check.

import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { changedFiles, decide, reportLines, select, summary } from "./affected-tests.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PROGRAM = fileURLToPath(new URL("./affected-tests.mjs", import.meta.url));
const FLOWS = join(ROOT, "flows");
const JAIPH = process.env.FACTORY_JAIPH ?? "jaiph";

const exists = (root, file) => {
  try {
    readFileSync(join(root, file));
    return true;
  } catch {
    return false;
  }
};

function write(root, file, text) {
  const path = join(root, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function tree() {
  const root = mkdtempSync(join(tmpdir(), "affected-"));
  write(root, "server/leaf.mjs", "export const value = 1;\n");
  write(root, "server/mid.mjs", "export { value } from \"./leaf.mjs\";\n");
  write(root, "server/mid.test.mjs", "import test from \"node:test\";\nimport assert from \"node:assert/strict\";\nimport { writeFileSync } from \"node:fs\";\nimport { value } from \"./mid.mjs\";\ntest(\"mid\", () => { assert.equal(value, 1); writeFileSync(\"affected-ran.txt\", \"yes\\n\"); });\n");
  write(root, "test/mid.test.mjs", "import test from \"node:test\";\nimport assert from \"node:assert/strict\";\nimport { value } from \"../server/mid.mjs\";\ntest(\"through\", () => assert.equal(value, 1));\n");
  write(root, "server/other.mjs", "export const other = 2;\n");
  write(root, "server/other.test.mjs", "import test from \"node:test\";\ntest(\"other\", () => { throw new Error(\"other suite must not run\"); });\n");
  write(root, "server/lonely.mjs", "export const lonely = 3;\n");
  write(root, "test/docs.test.mjs", "const path = \"docs/guide.md\";\n");
  write(root, "test/harness.mjs", "export const harness = true;\n");
  write(root, "test/fixtures/setup.mjs", "export const setup = true;\n");
  write(root, "test/uses-setup.test.mjs", "import test from \"node:test\";\nimport \"./fixtures/setup.mjs\";\ntest(\"uses setup\", () => {});\n");
  write(root, "flows/x.jh", "# flow\n");
  write(root, "contract.json", "{}\n");
  write(root, "package.json", "{}\n");
  write(root, "docs/guide.md", "# guide\n");
  write(root, "README.md", "# readme\n");
  write(root, ".jaiph/factory/factory.json", "{}\n");
  return root;
}

const filesOf = (decision) => decision.tests.map((item) => item.file);

test("a server module change selects that module's tests and their importers, not the whole suite", () => {
  const root = tree();
  try {
    const decision = select(root, ["server/leaf.mjs"]);
    assert.equal(decision.mode, "affected");
    assert.deepEqual(filesOf(decision), ["server/mid.test.mjs", "test/mid.test.mjs"]);
    assert.equal(decision.flows, "");
    assert.equal(decision.tests[0].reason, "imports server/leaf.mjs through server/mid.mjs");
    assert.match(summary(decision), /server\/mid\.test\.mjs \(imports server\/leaf\.mjs through server\/mid\.mjs\)/);
    assert.ok(reportLines(decision).every((line) => line.startsWith("affected: ")));
    const direct = select(root, ["server/mid.mjs"]);
    assert.equal(direct.tests[0].reason, "imports server/mid.mjs");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a changed test file runs itself", () => {
  const root = tree();
  try {
    const decision = select(root, ["server/other.test.mjs"]);
    assert.deepEqual(decision.tests, [{ file: "server/other.test.mjs", reason: "changed test file" }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a flows or contract change selects jaiph test flows", () => {
  const root = tree();
  try {
    const flows = select(root, ["flows/x.jh"]);
    assert.equal(flows.mode, "affected");
    assert.deepEqual(flows.tests, []);
    assert.equal(flows.flows, "flows/x.jh changed");
    assert.match(summary(flows), /jaiph test flows \(flows\/x\.jh changed\)/);
    const contract = select(root, ["contract.json"]);
    assert.equal(contract.flows, "contract.json changed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Build serves ordinary issues only, and the factory refuses their patches
// that touch .jaiph/: testing one only delays the refusal.
test("a change under .jaiph selects nothing, whatever else changed", () => {
  const root = tree();
  try {
    for (const files of [[".jaiph/factory/flows/note.md"], [".jaiph/factory/flows/triage.jh", "server/leaf.mjs", "package.json"], [".JAIPH/x.jh"]]) {
      const decision = select(root, files);
      assert.equal(decision.mode, "affected", files.join(" "));
      assert.deepEqual(decision.tests, []);
      assert.equal(decision.flows, "");
    }
    const decision = select(root, [".jaiph/factory/flows/note.md"]);
    assert.equal(summary(decision), "affected: none (.jaiph/factory/flows/note.md changed; a Build's patch may not change .jaiph/, so the factory refuses it)");
    assert.deepEqual(reportLines(decision), [summary(decision)]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a package.json or lockfile change runs nothing and the full check waits for Integrate", () => {
  const root = tree();
  try {
    assert.match(select(root, ["package.json"]).reason, /^package\.json changed$/);
    assert.equal(select(root, ["package.json"]).mode, "skip");
    assert.match(select(root, ["npm-shrinkwrap.json"]).reason, /npm-shrinkwrap\.json changed/);
    assert.equal(summary(select(root, ["package-lock.json"])), "the full check runs in Integrate (package-lock.json changed)");
    assert.equal(select(root, ["package.json", "server/leaf.mjs"]).mode, "skip", "a lockfile outweighs a selection");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a docs-only change selects only the docs tests", () => {
  const root = tree();
  try {
    const decision = select(root, ["docs/guide.md", "README.md"]);
    assert.equal(decision.mode, "affected");
    assert.deepEqual(decision.tests, [{ file: "test/docs.test.mjs", reason: "docs test" }]);
    assert.equal(decision.flows, "");
    const mixed = select(root, ["docs/guide.md", "server/leaf.mjs"]);
    assert.deepEqual(filesOf(mixed), ["server/mid.test.mjs", "test/mid.test.mjs"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a helper change runs the tests that import it, and nothing when none does", () => {
  const root = tree();
  try {
    const used = select(root, ["test/fixtures/setup.mjs"]);
    assert.equal(used.mode, "affected");
    assert.deepEqual(used.tests, [{ file: "test/uses-setup.test.mjs", reason: "imports test/fixtures/setup.mjs" }]);
    const alone = select(root, ["test/harness.mjs"]);
    assert.equal(alone.mode, "skip");
    assert.equal(summary(alone), "the full check runs in Integrate (test/harness.mjs changed and no test imports it)");
    assert.match(select(root, ["server/harness.mjs"]).reason, /server\/harness\.mjs changed and no test imports it/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an empty selection for a code change runs nothing and says so", () => {
  const root = tree();
  try {
    const decision = select(root, ["server/lonely.mjs"]);
    assert.equal(decision.mode, "skip");
    assert.match(decision.reason, /code changed and no test was selected/);
    assert.equal(summary(decision), "the full check runs in Integrate (code changed and no test was selected)");
    assert.equal(select(root, []).reason, "no changed files");
    assert.equal(summary(select(root, [])), "the full check runs in Integrate (no changed files)");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a change to this module selects its own test and not the suite", () => {
  const decision = select(ROOT, ["server/workspace/affected-tests.mjs"]);
  assert.equal(decision.mode, "affected");
  assert.deepEqual(filesOf(decision), ["server/workspace/affected-tests.test.mjs"]);
  assert.equal(decision.tests[0].reason, "imports server/workspace/affected-tests.mjs");
});

function git(cwd, ...args) {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, stdio: "ignore" });
}

function committed(config = {}) {
  const root = tree();
  write(root, ".jaiph/factory/factory.json", `${JSON.stringify(config)}\n`);
  git(root, "init", "--quiet", "--initial-branch", "main");
  git(root, "add", "-A");
  git(root, "commit", "--quiet", "-m", "base");
  return root;
}

test("kind and reason follow the working tree, whatever factory.json says about build_check", () => {
  const root = committed({ build_check: "full" });
  try {
    write(root, "FACTORY_DEMO.md", "- built: NEEDS_REPAIR\n");
    const demo = decide(root);
    assert.equal(demo.mode, "skip", "a file no test imports is not a trusted selection");
    assert.match(demo.reason, /no test was selected/);
    assert.ok(changedFiles(root).includes("FACTORY_DEMO.md"));
    rmSync(join(root, "FACTORY_DEMO.md"));

    write(root, "server/leaf.mjs", "// touched\nexport const value = 1;\n");
    const selected = decide(root);
    assert.equal(selected.mode, "affected", "the old build_check full is ignored");
    assert.deepEqual(filesOf(selected), ["server/mid.test.mjs", "test/mid.test.mjs"]);

    write(root, "package.json", "{\"name\":\"touched\"}\n");
    const reason = spawnSync(process.execPath, [PROGRAM, "reason", root], { encoding: "utf8" });
    assert.equal(reason.status, 0, reason.stderr);
    assert.equal(reason.stdout, "the full check runs in Integrate (package.json changed)\n");
    const kind = spawnSync(process.execPath, [PROGRAM, "kind", root], { encoding: "utf8" });
    assert.equal(kind.stdout, "skip\n");
    const run = spawnSync(process.execPath, [PROGRAM, "run", root], { encoding: "utf8" });
    assert.equal(run.status, 0, "a skip runs nothing and does not fail the build");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function runFlow(root, { scratch, contract, command, call, module = "build.jh" }) {
  const work = root;
  // Jaiph refuses imports from outside the workspace: the entry file and a
  // copy of the flows get their own one, so the project under test stays clean.
  const entry = mkdtempSync(join(tmpdir(), "affected-flow-"));
  cpSync(FLOWS, join(entry, "flows"), { recursive: true });
  write(entry, "call.jh", `import "./flows/${module}" as build_flow
export def main() {
  const out = build_flow.${call}("${work}", "${command}", "I-0007")
  log "\${out}"
}
`);
  const env = { ...process.env, JAIPH_RUNS_DIR: join(root, "runs") };
  delete env.JAIPH_RUN_ID;
  const [bin, ...prefix] = JAIPH.split(" ").filter(Boolean);
  const child = spawn(bin, [...prefix, "run", "--env", `FACTORY_JAIPH=${JAIPH}`, "--env", `FACTORY_SCRATCH=${scratch}`, "--env", `FACTORY_CONTRACT=${contract}`, join(entry, "call.jh")], {
    cwd: root, env, stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  const timer = setTimeout(() => child.kill("SIGKILL"), 20000);
  return new Promise((done) => child.on("exit", (code) => { clearTimeout(timer); done({ code, output }); }));
}

test("Build runs the affected tests and not the full check", async () => {
  const root = committed();
  const scratch = join(root, "scratch");
  try {
    write(root, "server/leaf.mjs", "// touched\nexport const value = 1;\n");
    const { code, output } = await runFlow(root, { scratch, contract: join(ROOT, "contract.json"), command: "echo full-check-ran > full-ran.txt", call: "build_verify" });
    assert.equal(code, 0, output);
    assert.equal(readFileSync(join(root, "affected-ran.txt"), "utf8"), "yes\n");
    assert.equal(exists(root, "full-ran.txt"), false);
    assert.match(output, /affected: server\/mid\.test\.mjs \(imports server\/leaf\.mjs through server\/mid\.mjs\); test\/mid\.test\.mjs \(imports server\/leaf\.mjs through server\/mid\.mjs\)/);
    assert.doesNotMatch(output, /the full check runs in Integrate/);
    assert.match(output, /\bpassed\b/, "a trusted selection records check passed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a test that hangs fails after the time limit, with its file named, instead of holding the Build", () => {
  const root = committed();
  try {
    write(root, "server/leaf.mjs", "// touched\nexport const value = 1;\n");
    write(root, "server/mid.test.mjs", "import test from \"node:test\";\nimport \"./mid.mjs\";\ntest(\"hangs\", () => new Promise(() => {}));\n");
    const started = Date.now();
    const env = { ...process.env, FACTORY_TEST_TIMEOUT_MS: "1000" };
    delete env.NODE_TEST_CONTEXT;
    const run = spawnSync(process.execPath, [PROGRAM, "run", root], { cwd: root, encoding: "utf8", timeout: 60000, env });
    assert.notEqual(run.status, 0, run.stdout + run.stderr);
    assert.ok(Date.now() - started < 30000, "it did not wait for the hang");
    assert.match(run.stdout, /still failing alone: server\/mid\.test\.mjs/);
    assert.match(run.stdout, /timed out after 1000ms|cancelled/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a package.json change in Build runs nothing and logs one line", async () => {
  const root = committed();
  const scratch = join(root, "scratch");
  try {
    write(root, "package.json", "{\"name\":\"touched\"}\n");
    const { code, output } = await runFlow(root, { scratch, contract: join(ROOT, "contract.json"), command: "echo full-check-ran > full-ran.txt", call: "build_verify" });
    assert.equal(code, 0, output);
    assert.match(output, /the full check runs in Integrate \(package\.json changed\)/);
    assert.match(output, /\bnot_run\b/, "a skip records check not_run, never passed");
    assert.doesNotMatch(output, /\bpassed\b/);
    assert.equal(exists(root, "full-ran.txt"), false);
    assert.equal(exists(root, "affected-ran.txt"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a Build that touches .jaiph runs no tests, so the refusal comes at once", async () => {
  const root = committed();
  const scratch = join(root, "scratch");
  try {
    write(root, ".jaiph/factory/flows/note.md", "agents were here\n");
    write(root, "server/leaf.mjs", "// touched\nexport const value = 1;\n");
    const { code, output } = await runFlow(root, { scratch, contract: join(ROOT, "contract.json"), command: "echo full-check-ran > full-ran.txt", call: "build_verify" });
    assert.equal(code, 0, output);
    assert.match(output, /affected: none \(\.jaiph\/factory\/flows\/note\.md changed; a Build's patch may not change \.jaiph\//);
    assert.equal(exists(root, "affected-ran.txt"), false);
    assert.equal(exists(root, "full-ran.txt"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an old build_check full in factory.json does not make Build run the full check", async () => {
  const root = committed({ build_check: "full" });
  const scratch = join(root, "scratch");
  try {
    write(root, "server/leaf.mjs", "// touched\nexport const value = 1;\n");
    const { code, output } = await runFlow(root, { scratch, contract: join(ROOT, "contract.json"), command: "echo full-check-ran > full-ran.txt", call: "build_verify" });
    assert.equal(code, 0, output);
    assert.equal(exists(root, "full-ran.txt"), false);
    assert.equal(readFileSync(join(root, "affected-ran.txt"), "utf8"), "yes\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a missing selector runs nothing and says so", async () => {
  const root = committed();
  const scratch = join(root, "scratch");
  const contract = join(root, "elsewhere", "contract.json");
  try {
    write(root, "server/leaf.mjs", "// touched\nexport const value = 1;\n");
    mkdirSync(dirname(contract), { recursive: true });
    writeFileSync(contract, "{}\n");
    const { code, output } = await runFlow(root, { scratch, contract, command: "echo full-check-ran > full-ran.txt", call: "build_verify" });
    assert.equal(code, 0, output);
    assert.match(output, /the full check runs in Integrate \(affected-tests\.mjs is not installed beside the contract\)/);
    assert.match(output, /\bnot_run\b/, "a missing selector records check not_run");
    assert.equal(exists(root, "full-ran.txt"), false);
    assert.equal(exists(root, "affected-ran.txt"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// The workflows Build runs: build.jh and every file it imports, however deep.
function reachable(entry, seen = new Set()) {
  if (seen.has(entry)) return seen;
  seen.add(entry);
  for (const match of readFileSync(entry, "utf8").matchAll(/^import\s+"([^"]+)"/gm)) reachable(join(dirname(entry), match[1]), seen);
  return seen;
}

test("nothing Build or a repair round runs reaches run_check", () => {
  const files = [...reachable(join(FLOWS, "build.jh"))];
  assert.ok(files.length > 1, "the scan follows build.jh's imports");
  for (const file of files) {
    const code = readFileSync(file, "utf8").split("\n").filter((line) => !line.trim().startsWith("#")).join("\n");
    assert.equal(/run_check|check_command/.test(code), false, `${file} must not run the full check`);
  }
  assert.equal(files.some((file) => file.endsWith("lib/tests.jh")), false, "Build does not import the test recipe");
});

test("Integrate runs the full command", async () => {
  const text = readFileSync(join(FLOWS, "integrate.jh"), "utf8");
  assert.match(text, /run_check\(/);
  assert.equal(text.includes("build_verify"), false);
  assert.equal(text.includes("affected-tests"), false);
  const root = committed();
  const scratch = join(root, "scratch");
  try {
    write(root, "server/leaf.mjs", "// touched\nexport const value = 1;\n");
    const { code, output } = await runFlow(root, { scratch, contract: join(ROOT, "contract.json"), command: "echo CHECK_FULL > full-ran.txt", call: "run_check", module: "lib/tests.jh" });
    assert.equal(code, 0, output);
    assert.match(readFileSync(join(root, "full-ran.txt"), "utf8"), /CHECK_FULL/);
    assert.equal(exists(root, "affected-ran.txt"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a failing test file is named from node --test output, so it can be run again alone", async () => {
  const { failedFiles } = await import("./affected-tests.mjs");
  const output = [
    "# Subtest: test/a.test.mjs",
    "ok 1 - test/a.test.mjs",
    "# Subtest: test/b.test.mjs",
    "    not ok 1 - an inner test",
    "not ok 2 - test/b.test.mjs",
    "not ok 3 - /repo/server/c.test.mjs",
  ].join("\n");
  assert.deepEqual(failedFiles(output, ["test/a.test.mjs", "test/b.test.mjs", "server/c.test.mjs"]), ["test/b.test.mjs", "server/c.test.mjs"]);
  assert.deepEqual(failedFiles("ok 1 - test/a.test.mjs", ["test/a.test.mjs"]), []);
});
