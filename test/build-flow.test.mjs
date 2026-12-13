// Build's verify step and builder prompt, which the stub workflows replace in
// every other test. They run under `jaiph test` in a scratch workspace (a
// copy of the shipped flows, one skill, one related repository) with a
// stand-in selector beside a copy of contract.json:
//   - the selected tests run when the selection is trusted, nothing runs when
//     it is not, a failing selection fails the step, and the check command
//     never runs (there is no run_check step);
//   - the prompt carries the skills, the related repositories and the def
//     contract.

import assert from "node:assert/strict";
import { execFileSync, execFile } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { before, test } from "node:test";
import { fileURLToPath } from "node:url";

const home = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const JAIPH = process.env.FACTORY_JAIPH ?? "jaiph";
const root = mkdtempSync(join(tmpdir(), "factory-build-flow-"));
const work = join(root, "work");
const scratch = join(root, "scratch");
const selectorDir = join(work, "server", "workspace");
const contract = join(work, "contract.json");

const SELECTOR = `import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const mode = readFileSync(join(here, "mode"), "utf8").trim();
const [, , verb, dir] = process.argv;
if (verb === "kind") console.log(mode === "skip" ? "skip" : "affected");
if (verb === "reason") console.log("stand-in selection");
if (verb === "run") {
  appendFileSync(join(here, "ran.log"), dir + "\\n");
  process.exit(mode === "fail" ? 1 : 0);
}
`;

before(() => {
  mkdirSync(selectorDir, { recursive: true });
  mkdirSync(scratch, { recursive: true });
  cpSync(join(home, "flows"), join(work, "flows"), { recursive: true });
  cpSync(join(home, "contract.json"), contract);
  writeFileSync(join(selectorDir, "affected-tests.mjs"), SELECTOR);
  for (const name of ["prompt", "verify", "outcome"]) cpSync(join(home, "test", "fixtures", "build-flow", `${name}.test.jh`), join(work, "flows", `${name}.test.jh`));
  const skill = join(work, ".jaiph", "factory");
  cpSync(join(home, "scorers"), join(skill, "scorers"), { recursive: true });
  mkdirSync(join(skill, "skills", "demo-skill"), { recursive: true });
  writeFileSync(join(skill, "skills.json"), JSON.stringify({ stages: { "demo-skill": ["build"] } }));
  writeFileSync(join(skill, "skills", "demo-skill", "SKILL.md"), "---\nname: demo-skill\ndescription: Shows how a demo is made\n---\nSteps.\n");
  // The related repositories the factory hands over sit beside the workspace.
  mkdirSync(join(root, "handoff"), { recursive: true });
  writeFileSync(join(root, "handoff", "context.md"), "- sibling-repo: read-only checkout at /related/sibling-repo\n");
  const git = (...argv) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...argv], { cwd: work });
  git("init", "--quiet");
  git("add", "-A");
  git("commit", "--quiet", "-m", "base");
});

function flowTest(name) {
  const env = { FACTORY_CONTRACT: contract, FACTORY_SCRATCH: scratch, FACTORY_JAIPH: JAIPH };
  const grants = Object.entries(env).flatMap(([key, value]) => ["--env", `${key}=${value}`]);
  return new Promise((done) => {
    execFile(JAIPH, ["test", ...grants, join(work, "flows", `${name}.test.jh`)], { cwd: work, timeout: 120_000 }, (error, stdout, stderr) => {
      done({ ok: !error, output: `${stdout}${stderr}` });
    });
  });
}

function select(mode) {
  writeFileSync(join(selectorDir, "mode"), mode);
  writeFileSync(join(selectorDir, "ran.log"), "");
  return flowTest("verify");
}

const ran = () => readFileSync(join(selectorDir, "ran.log"), "utf8").trim().split("\n").filter(Boolean);

test("a trusted selection runs its tests, and passes when they pass", async () => {
  const result = await select("affected");
  assert.ok(result.ok, result.output);
  assert.deepEqual(ran(), ["/tmp"]);
});

test("a failing selection fails the step, so the builder is asked to repair", async () => {
  const result = await select("fail");
  assert.ok(!result.ok);
  assert.deepEqual(ran(), ["/tmp"]);
});

test("an untrusted selection runs nothing, and the check command is never run by Build", async () => {
  const result = await select("skip");
  assert.ok(result.ok, "the check command (exit 1) did not run");
  assert.deepEqual(ran(), []);
  const passed = await select("affected");
  assert.ok(passed.ok, "nor with a trusted selection");
});

test("a skip yields patch.check not_run with the selector reason", async () => {
  writeFileSync(join(selectorDir, "mode"), "skip");
  writeFileSync(join(selectorDir, "ran.log"), "");
  const result = await flowTest("outcome");
  assert.ok(result.ok, result.output);
  assert.deepEqual(ran(), []);
});

test("the builder's prompt carries the skills, the related repositories and the def contract", async () => {
  const result = await flowTest("prompt");
  assert.ok(result.ok, result.output);
  assert.ok(existsSync(join(work, "flows", "prompt.test.jh")));
});
