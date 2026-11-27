// The workflows' full check takes a check slot (server/workspace/check-slots.mjs):
// run_check waits while the slots are full and runs once one is free; the
// targeted tests an agent runs take none.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { CheckSlots } from "../server/workspace/index.mjs";

const HOME = fileURLToPath(new URL("..", import.meta.url));
const FLOWS = join(HOME, "flows");
const JAIPH = process.env.FACTORY_JAIPH ?? "jaiph";

async function until(what, check, ms = 30000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 50));
  }
}

// Runs lib/tests.jh's run_check for issue I-0007 with `jaiph run`, as the
// workers grant it: jaiph, the scratch directory and the installation's contract.
function runCheck(root, scratch, contract, command) {
  const work = join(root, "work");
  mkdirSync(work, { recursive: true });
  // Jaiph refuses imports from outside the workspace: use a copy inside it.
  cpSync(FLOWS, join(root, "flows"), { recursive: true });
  writeFileSync(join(root, "check.jh"), `import "./flows/lib/tests.jh" as tests\nexport def main() {\n  const out = tests.run_check("${work}", "${command}", "I-0007")\n  log "\${out}"\n}\n`);
  const child = spawn(JAIPH.split(" ")[0], [...JAIPH.split(" ").slice(1), "run", "--env", `FACTORY_JAIPH=${JAIPH}`, "--env", `FACTORY_SCRATCH=${scratch}`, "--env", `FACTORY_CONTRACT=${contract}`, join(root, "check.jh")], {
    cwd: root, env: { ...process.env, JAIPH_RUNS_DIR: join(root, "runs") }, stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  return new Promise((done) => child.on("exit", (code) => done({ code, output })));
}

test("the workflows' check waits for a slot, naming its holder, and runs once one is free", async () => {
  const root = mkdtempSync(join(tmpdir(), "check-slots-flow-"));
  const scratch = join(root, "scratch");
  const slots = new CheckSlots(join(scratch, ".check-slots"));
  slots.setLimit(1);
  const holder = slots.entry("I-0001", "another-run");
  assert.equal(slots.tryTake(holder).taken, true);

  const finished = runCheck(root, scratch, join(HOME, "contract.json"), "echo checked with $FACTORY_CHECK_CPUS cpus");
  await until("the check to wait for a slot", () => slots.read().waiters.length === 1);
  const [waiter] = slots.read().waiters;
  assert.equal(waiter.issue, "I-0007");
  assert.match(waiter.run, /^\d{4}-\d{2}-\d{2}~.+check\.jh$/, "the run's journal key, so the watchdog finds it");
  assert.equal(slots.waitNote(waiter.run), "waiting for a check slot: 1 of 1 in use by I-0001");
  slots.release(holder);

  const { code, output } = await finished;
  assert.equal(code, 0, output);
  assert.match(output, /waiting for a check slot: 1 of 1 in use by I-0001/);
  assert.match(output, /checked with \d+ cpus/);
  assert.deepEqual(readdirSync(join(scratch, ".check-slots")).filter((name) => name !== "limit"), [], "the slot is released");
});

test("an installation without check slots runs the check at once", async () => {
  const root = mkdtempSync(join(tmpdir(), "check-slots-flow-"));
  const { code, output } = await runCheck(root, join(root, "scratch"), join(root, "contract.json"), "echo plain check");
  assert.equal(code, 0, output);
  assert.match(output, /plain check/);
});

function flowFiles(dir, prefix = "") {
  const out = [];
  for (const name of readdirSync(dir)) {
    const rel = prefix ? `${prefix}/${name}` : name;
    if (statSync(join(dir, name)).isDirectory()) out.push(...flowFiles(join(dir, name), rel));
    else if (name.endsWith(".jh") && !name.endsWith(".test.jh")) out.push(rel);
  }
  return out;
}

test("only the full check takes a slot: the tests agents run in their work are not limited", () => {
  const users = [];
  for (const name of flowFiles(FLOWS)) {
    const text = readFileSync(join(FLOWS, name), "utf8");
    if (text.includes("check-slots.mjs")) users.push(name);
  }
  assert.deepEqual(users, ["lib/tests.jh"]);
  const recipe = readFileSync(join(FLOWS, "lib/tests.jh"), "utf8");
  const script = /export script run_check[^]*?\n'''\n/.exec(recipe)[0];
  assert.match(script, /check-slots\.mjs/, "run_check takes the slot");
  const rest = recipe.replace(script, "").split("\n").filter((line) => !line.trim().startsWith("#"));
  assert.equal(rest.some((line) => line.includes("check-slots")), false, "nothing else in the recipe does");
});
