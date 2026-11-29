// What Build runs instead of the full check: the tests a change can affect,
// and the cases that are not trusted and fall back. Check keeps run_check,
// which always runs the command it is given and takes a full-check slot.

import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { changedFiles, decide, reportLines, select, summary } from "./affected-tests.mjs";
import { CheckSlots } from "./check-slots.mjs";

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

test("a package.json or lockfile change falls back to the full check", () => {
  const root = tree();
  try {
    assert.match(select(root, ["package.json"]).reason, /^package\.json changed$/);
    assert.equal(select(root, ["package.json"]).mode, "full");
    assert.match(select(root, ["npm-shrinkwrap.json"]).reason, /npm-shrinkwrap\.json changed/);
    assert.match(summary(select(root, ["package-lock.json"])), /^full check: package-lock\.json changed$/);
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

test("a harness or test-helper change falls back to the full check", () => {
  const root = tree();
  try {
    assert.equal(select(root, ["test/harness.mjs"]).mode, "full");
    assert.match(select(root, ["test/harness.mjs"]).reason, /test\/harness\.mjs changed/);
    assert.match(select(root, ["test/fixtures/setup.mjs"]).reason, /test\/fixtures\/setup\.mjs changed/);
    assert.match(select(root, ["server/harness.mjs"]).reason, /server\/harness\.mjs changed/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an empty selection for a code change falls back to the full check", () => {
  const root = tree();
  try {
    const decision = select(root, ["server/lonely.mjs"]);
    assert.equal(decision.mode, "full");
    assert.match(decision.reason, /code changed and no test was selected/);
    assert.match(summary(decision), /^full check: code changed and no test was selected$/);
    assert.equal(select(root, []).reason, "no changed files");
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

test("kind and reason follow build_check and the working tree", () => {
  const root = committed();
  try {
    write(root, "FACTORY_DEMO.md", "- built: NEEDS_REPAIR\n");
    const demo = decide(root);
    assert.equal(demo.mode, "full", "a file no test imports is not a trusted selection");
    assert.match(demo.reason, /no test was selected/);
    assert.ok(changedFiles(root).includes("FACTORY_DEMO.md"));
    rmSync(join(root, "FACTORY_DEMO.md"));

    write(root, "server/leaf.mjs", "// touched\nexport const value = 1;\n");
    const selected = decide(root);
    assert.equal(selected.mode, "affected");
    assert.deepEqual(filesOf(selected), ["server/mid.test.mjs", "test/mid.test.mjs"]);

    write(root, ".jaiph/factory/factory.json", "{\"build_check\":\"full\"}\n");
    assert.equal(decide(root).reason, "build_check is full");
    write(root, ".jaiph/factory/factory.json", "{\"build_check\":\"sometimes\"}\n");
    assert.equal(decide(root).mode, "invalid");

    const reason = spawnSync(process.execPath, [PROGRAM, "reason", root], { encoding: "utf8" });
    assert.equal(reason.status, 0, reason.stderr);
    assert.match(reason.stdout, /build_check must be affected or full, not sometimes/);
    const kind = spawnSync(process.execPath, [PROGRAM, "kind", root], { encoding: "utf8" });
    assert.equal(kind.stdout, "invalid\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function runFlow(root, { scratch, contract, command, call }) {
  const work = root;
  // Jaiph refuses imports from outside the workspace: the entry file and a
  // copy of the flows get their own one, so the project under test stays clean.
  const entry = mkdtempSync(join(tmpdir(), "affected-flow-"));
  cpSync(FLOWS, join(entry, "flows"), { recursive: true });
  write(entry, "call.jh", `import "./flows/build.jh" as build_flow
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

async function until(what, probe, ms = 15000) {
  const end = Date.now() + ms;
  while (!probe()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 50));
  }
}

test("Build runs the affected tests and does not take a full-check slot", async () => {
  const root = committed({ build_check: "affected" });
  const scratch = join(root, "scratch");
  try {
    write(root, "server/leaf.mjs", "// touched\nexport const value = 1;\n");
    const slots = new CheckSlots(join(scratch, ".check-slots"));
    slots.setLimit(1);
    const holder = slots.entry("I-0001", "another-run");
    assert.equal(slots.tryTake(holder).taken, true);
    const { code, output } = await runFlow(root, { scratch, contract: join(ROOT, "contract.json"), command: "echo full-check-ran > full-ran.txt", call: "build_verify" });
    assert.equal(code, 0, output);
    assert.equal(readFileSync(join(root, "affected-ran.txt"), "utf8"), "yes\n");
    assert.equal(exists(root, "full-ran.txt"), false);
    assert.match(output, /affected: server\/mid\.test\.mjs \(imports server\/leaf\.mjs through server\/mid\.mjs\); test\/mid\.test\.mjs \(imports server\/leaf\.mjs through server\/mid\.mjs\)/);
    assert.doesNotMatch(output, /full check:/);
    assert.doesNotMatch(output, /waiting for a check slot/);
    assert.equal(slots.read().holders.length, 1, "the other holder still has the only slot");
    slots.release(holder);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a package.json change in Build falls back to the full check and takes a slot", async () => {
  const root = committed({ build_check: "affected" });
  const scratch = join(root, "scratch");
  try {
    write(root, "package.json", "{\"name\":\"touched\"}\n");
    const slots = new CheckSlots(join(scratch, ".check-slots"));
    slots.setLimit(1);
    const holder = slots.entry("I-0001", "another-run");
    assert.equal(slots.tryTake(holder).taken, true);
    const finished = runFlow(root, { scratch, contract: join(ROOT, "contract.json"), command: "echo full-check-ran > full-ran.txt", call: "build_verify" });
    await until("the fallback to wait for a slot", () => slots.read().waiters.length === 1);
    assert.match(slots.waitNote(slots.read().waiters[0].run), /waiting for a check slot: 1 of 1 in use by I-0001/);
    slots.release(holder);
    const { code, output } = await finished;
    assert.equal(code, 0, output);
    assert.match(output, /full check: package\.json changed/);
    assert.match(readFileSync(join(root, "full-ran.txt"), "utf8"), /full-check-ran/);
    assert.equal(exists(root, "affected-ran.txt"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a Build that touches .jaiph runs no tests, so the refusal comes at once", async () => {
  const root = committed({ build_check: "affected" });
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

test("build_check full makes Build run the full check", async () => {
  const root = committed({ build_check: "full" });
  const scratch = join(root, "scratch");
  try {
    write(root, "server/leaf.mjs", "// touched\nexport const value = 1;\n");
    const { code, output } = await runFlow(root, { scratch, contract: join(ROOT, "contract.json"), command: "echo full-check-ran > full-ran.txt", call: "build_verify" });
    assert.equal(code, 0, output);
    assert.match(output, /full check: build_check is full/);
    assert.match(readFileSync(join(root, "full-ran.txt"), "utf8"), /full-check-ran/);
    assert.equal(exists(root, "affected-ran.txt"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an invalid build_check is refused", async () => {
  const root = committed({ build_check: "sometimes" });
  const scratch = join(root, "scratch");
  try {
    const { code, output } = await runFlow(root, { scratch, contract: join(ROOT, "contract.json"), command: "echo full-check-ran > full-ran.txt", call: "build_verify" });
    assert.notEqual(code, 0, output);
    assert.match(output, /build_check must be affected or full, not sometimes/);
    assert.equal(exists(root, "full-ran.txt"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a missing selector falls back to the full check", async () => {
  const root = committed();
  const scratch = join(root, "scratch");
  const contract = join(root, "elsewhere", "contract.json");
  try {
    write(root, "server/leaf.mjs", "// touched\nexport const value = 1;\n");
    mkdirSync(dirname(contract), { recursive: true });
    writeFileSync(contract, "{}\n");
    const { code, output } = await runFlow(root, { scratch, contract, command: "echo full-check-ran > full-ran.txt", call: "build_verify" });
    assert.equal(code, 0, output);
    assert.match(output, /affected-tests\.mjs is not installed beside the contract/);
    assert.match(readFileSync(join(root, "full-ran.txt"), "utf8"), /full-check-ran/);
    assert.equal(exists(root, "affected-ran.txt"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Integrate runs the full command whatever build_check is", async () => {
  for (const name of ["integrate.jh"]) {
    const text = readFileSync(join(FLOWS, name), "utf8");
    assert.match(text, /run_check\(/, name);
    assert.equal(text.includes("build_verify"), false, name);
    assert.equal(text.includes("affected-tests"), false, name);
  }
  const root = committed({ build_check: "affected" });
  const scratch = join(root, "scratch");
  try {
    write(root, "server/leaf.mjs", "// touched\nexport const value = 1;\n");
    const { code, output } = await runFlow(root, { scratch, contract: join(ROOT, "contract.json"), command: "echo CHECK_FULL > full-ran.txt", call: "run_check" });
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
