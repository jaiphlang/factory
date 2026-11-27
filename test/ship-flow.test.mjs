// The shipped ship flow (flows/ship.jh), run by jaiph on scratch
// repositories: by default it pulls the commit it is given into your
// checkout and returns {status: shipped | refused | failed, commit, steps,
// reason}, with git's own reason for any other failure. A step a
// repository adds to main runs after a successful pull, never after a
// refused one, and a step that fails makes the ship failed.

import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const home = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const root = mkdtempSync(join(tmpdir(), "factory-ship-"));
const git = (cwd, ...argv) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...argv], { cwd, encoding: "utf8" }).trim();

// Calls ship.main with the clone's head.
const ENTRY = `import "./ship.jh" as ship
import "./lib/git.jh" as git

export def main(target, branch) {
  const head = git.head(".")
  return ship.main(head, target, branch)
}
`;

// A repository's own step after the pull, as a repository adds it to main:
// it records the commit next to the checkout, or fails when a .fail file is
// there, and its line joins the steps.
const MARK_STEP = [
  "script mark_shipped = '''",
  '  echo "$2" > "$1.marker"',
  '  test ! -e "$1.fail"',
  '  printf "marked %s" "$2"',
  "'''",
  "",
  "def marked(commit, target, steps) {",
  "  mark_shipped(target, commit) catch (problem) {",
  '    return ship_result("s:failed", "c:${commit}", "t:${steps}", "r:the marker step failed")',
  "  }",
  '  const line = "marked ${commit}"',
  '  const all = """',
  '    ${steps}',
  '    ${line}',
  '  """',
  '  return ship_result("s:shipped", "c:${commit}", "t:${all}", "r:")',
  "}",
  "",
].join("\n");

const DEFAULT_RETURN = 'return ship_result("s:shipped", "c:${commit}", "t:${steps}", "r:")';

// The factory's clone (the jaiph workspace, holding the workflows) and a
// checkout of it, set up by `arrange`. `step` adds the repository's step.
function scenario(name, arrange, { step = false } = {}) {
  const dir = join(root, name);
  const clone = join(dir, "clone");
  mkdirSync(clone, { recursive: true });
  git(clone, "init", "--quiet", "--initial-branch", "main");
  writeFileSync(join(clone, "README.md"), "v1\n");
  git(clone, "add", "-A");
  git(clone, "commit", "--quiet", "-m", "v1");
  const flows = join(dir, "flows");
  mkdirSync(join(flows, "lib"), { recursive: true });
  for (const file of ["common.jh", "git.jh", "prompts.jh"]) cpSync(join(home, "flows", "lib", file), join(flows, "lib", file));
  let ship = readFileSync(join(home, "flows", "ship.jh"), "utf8");
  if (step) {
    const custom = ship.replace(DEFAULT_RETURN, "return marked(commit, target, steps)");
    assert.notEqual(custom, ship, "ship.jh has the return this test replaces");
    ship = `${custom}\n${MARK_STEP}`;
  }
  writeFileSync(join(flows, "ship.jh"), ship);
  writeFileSync(join(flows, "try.jh"), ENTRY);
  const target = join(dir, "checkout");
  git(dir, "clone", "--quiet", clone, target);
  arrange({ clone, target });
  const args = ["run", "--env", `FACTORY_SCRATCH=${join(dir, "scratch")}`, "--workspace", clone, join(flows, "try.jh"), "--", target, "main"];
  return new Promise((done) => {
    execFile(process.env.FACTORY_JAIPH ?? "jaiph", args, { cwd: clone, env: { ...process.env, JAIPH_RUNS_DIR: join(dir, "runs") }, timeout: 180000 }, (error, stdout, stderr) => {
      const out = String(stdout);
      const at = out.lastIndexOf('{"status"');
      if (error || at < 0) return done({ error: `jaiph run failed: ${error?.message ?? ""}\n${out}\n${stderr}` });
      done({ shipped: JSON.parse(out.slice(at).trim().split("\n")[0]), clone, target });
    });
  });
}

const commitInClone = ({ clone }, path = "README.md") => {
  writeFileSync(join(clone, path), `${path} from the factory\n`);
  git(clone, "add", "-A");
  git(clone, "commit", "--quiet", "-m", `land ${path}`);
};

const runs = {};
before(() => {
  const landed = (more = () => {}) => (context) => {
    commitInClone(context);
    more(context);
  };
  runs.behind = scenario("behind", landed());
  runs.branch = scenario("branch", landed(({ target }) => git(target, "checkout", "--quiet", "-b", "topic")));
  runs.dirty = scenario("dirty", landed(({ target }) => writeFileSync(join(target, "README.md"), "edited\n")));
  runs.ahead = scenario("ahead", landed(({ target }) => {
    writeFileSync(join(target, "MINE.md"), "mine\n");
    git(target, "add", "-A");
    git(target, "commit", "--quiet", "-m", "mine");
  }));
  // Not a refusal of the flow's own: git itself cannot fast-forward.
  runs.untracked = scenario("untracked", (context) => {
    commitInClone(context, "NEW.md");
    writeFileSync(join(context.target, "NEW.md"), "mine, not tracked\n");
  });
  runs.gone = scenario("gone", landed(({ target }) => rmSync(target, { recursive: true, force: true })));
  runs.stepShipped = scenario("step-shipped", landed(), { step: true });
  runs.stepFailed = scenario("step-failed", landed(({ target }) => writeFileSync(`${target}.fail`, "")), { step: true });
  runs.stepRefused = scenario("step-refused", landed(({ target }) => writeFileSync(join(target, "README.md"), "edited\n")), { step: true });
});

after(() => rmSync(root, { recursive: true, force: true }));

async function result(name) {
  const outcome = await runs[name];
  assert.equal(outcome.error, undefined, outcome.error);
  return outcome;
}

test("shipped: the default pulls the commit into your checkout, as one step", async () => {
  const { shipped, clone, target } = await result("behind");
  const head = git(clone, "rev-parse", "HEAD");
  assert.deepEqual(shipped, { status: "shipped", commit: head, steps: [`Pulled ${head} into your checkout.`], reason: "" });
  assert.equal(git(target, "rev-parse", "HEAD"), head);
});

for (const [name, reason] of [
  ["branch", "your checkout is on 'topic', not 'main'"],
  ["dirty", "your checkout has uncommitted changes in 1 file"],
  ["ahead", "your main has commits the factory's clone has not taken yet; ship again once it has synced"],
]) {
  test(`refused, and nothing changed: ${reason}`, async () => {
    const { shipped, clone, target } = await result(name);
    assert.deepEqual(shipped, { status: "refused", commit: git(clone, "rev-parse", "HEAD"), steps: [], reason });
    assert.notEqual(git(target, "rev-parse", "HEAD"), git(clone, "rev-parse", "HEAD"), "never merged or forced");
  });
}

test("any other failure of the pull is refused with what git said", async () => {
  const { shipped } = await result("untracked");
  assert.equal(shipped.status, "refused");
  assert.match(shipped.reason, /^git pull failed: .*untracked working tree files would be overwritten/s);
  const gone = await result("gone");
  assert.equal(gone.shipped.status, "refused");
  assert.match(gone.shipped.reason, /^your checkout \S+checkout is not a directory$/);
});

test("a repository's own step runs after the pull and adds its line to the steps", async () => {
  const { shipped, clone, target } = await result("stepShipped");
  const head = git(clone, "rev-parse", "HEAD");
  assert.deepEqual(shipped, { status: "shipped", commit: head, steps: [`Pulled ${head} into your checkout.`, `marked ${head}`], reason: "" });
  assert.equal(readFileSync(`${target}.marker`, "utf8").trim(), head);
});

test("failed: a step that fails after the pull", async () => {
  const { shipped, clone } = await result("stepFailed");
  const head = git(clone, "rev-parse", "HEAD");
  assert.deepEqual(shipped, { status: "failed", commit: head, steps: [`Pulled ${head} into your checkout.`], reason: "the marker step failed" });
});

test("a refused pull stops the flow: the repository's step never runs", async () => {
  const { shipped, target } = await result("stepRefused");
  assert.equal(shipped.status, "refused");
  assert.equal(shipped.reason, "your checkout has uncommitted changes in 1 file");
  assert.equal(existsSync(`${target}.marker`), false);
});
