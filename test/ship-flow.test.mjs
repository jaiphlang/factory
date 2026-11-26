// The shipped ship flow (flows/steps/ship.jh), run by jaiph on scratch
// repositories: by default it is the pull and nothing else, with pull_into's
// refusals and result, and git's own reason for any other failure. A step a
// repository adds runs after a successful pull, never after a refused one.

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

// Calls ship.run on one checkout and pull_into on a twin of it.
const ENTRY = `import "./steps/ship.jh" as ship
import "./lib/git.jh" as git

def pull_outcome(target, branch) {
  git.pull_into(target, branch) catch (problem) {
    return "refused: \${problem}"
  }
  return "pulled"
}

export def main(ship_target, pull_target, branch) {
  const shipped = ship.run(ship_target, branch)
  const pulled = pull_outcome(pull_target, branch)
  return "\${pulled}|\${shipped}"
}
`;

// A repository step: it records the commit next to the checkout and says so.
const MARK_STEP = `script mark_shipped = '''
  echo "$2" > "$1.marker"
  printf "marked %s" "$2"
'''

def after_pull(target, head) {
  return mark_shipped(target, head)
}`;

// The factory's clone (the jaiph workspace, holding the workflows) and two
// identical checkouts of it, set up by `arrange`.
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
  mkdirSync(join(flows, "steps"), { recursive: true });
  for (const file of ["common.jh", "git.jh", "prompts.jh"]) cpSync(join(home, "flows", "lib", file), join(flows, "lib", file));
  const ship = readFileSync(join(home, "flows", "steps", "ship.jh"), "utf8");
  const custom = ship.replace(/def after_pull\(target, head\) \{\n {2}return ""\n\}/, MARK_STEP);
  assert.notEqual(custom, ship, "ship.jh has the after_pull this test replaces");
  writeFileSync(join(flows, "steps", "ship.jh"), step ? custom : ship);
  writeFileSync(join(flows, "try.jh"), ENTRY);
  const targets = ["ship", "pull"].map((which) => {
    const target = join(dir, which);
    git(dir, "clone", "--quiet", clone, target);
    return target;
  });
  for (const target of targets) arrange({ clone, target });
  const args = ["run", "--env", `FACTORY_SCRATCH=${join(dir, "scratch")}`, "--workspace", clone, join(flows, "try.jh"), "--", ...targets, "main"];
  const ran = new Promise((done) => {
    execFile(process.env.FACTORY_JAIPH ?? "jaiph", args, { cwd: clone, env: { ...process.env, JAIPH_RUNS_DIR: join(dir, "runs") }, timeout: 180000 }, (error, stdout, stderr) => {
      const out = String(stdout);
      const at = out.lastIndexOf('|{"head"');
      if (error || at < 0) return done({ error: `jaiph run failed: ${error?.message ?? ""}\n${out}\n${stderr}` });
      const start = out.lastIndexOf("\n", out.lastIndexOf("\n", at) - 1);
      done({
        pulled: out.slice(out.lastIndexOf("PASS def main"), at).replace(/^[^\n]*\n/, "").trim(),
        shipped: JSON.parse(out.slice(at + 1).trim().split("\n")[0]),
        start,
        clone,
        targets,
      });
    });
  });
  return ran;
}

const commitInClone = ({ clone }, path = "README.md") => {
  writeFileSync(join(clone, path), `${path} from the factory\n`);
  git(clone, "add", "-A");
  git(clone, "commit", "--quiet", "-m", `land ${path}`);
};
const once = (fn) => {
  let done = false;
  return (context) => {
    if (!done) fn(context);
    done = true;
  };
};

const runs = {};
before(() => {
  const landed = (more = () => {}) => {
    const land = once(commitInClone);
    return (context) => {
      land(context);
      more(context);
    };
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
    if (!existsSync(join(context.clone, "NEW.md"))) commitInClone(context, "NEW.md");
    writeFileSync(join(context.target, "NEW.md"), "mine, not tracked\n");
  });
  runs.gone = scenario("gone", landed(({ target }) => rmSync(target, { recursive: true, force: true })));
  runs.stepShipped = scenario("step-shipped", landed(), { step: true });
  runs.stepRefused = scenario("step-refused", landed(({ target }) => writeFileSync(join(target, "README.md"), "edited\n")), { step: true });
});

after(() => rmSync(root, { recursive: true, force: true }));

async function result(name) {
  const outcome = await runs[name];
  assert.equal(outcome.error, undefined, outcome.error);
  return outcome;
}

test("behind the clone: ship fast-forwards your checkout exactly as pull_into does, and runs no step of its own", async () => {
  const { pulled, shipped, clone, targets } = await result("behind");
  const head = git(clone, "rev-parse", "HEAD");
  assert.equal(pulled, "pulled");
  assert.deepEqual(shipped, { head, refused: "", steps: "" });
  for (const target of targets) assert.equal(git(target, "rev-parse", "HEAD"), head);
});

for (const [name, reason] of [
  ["branch", "your checkout is on 'topic', not 'main'"],
  ["dirty", "your checkout has uncommitted changes in 1 file"],
  ["ahead", "your main has commits the factory's clone has not taken yet; pull again"],
]) {
  test(`ship refuses as pull_into does: ${reason}`, async () => {
    const { pulled, shipped, clone, targets } = await result(name);
    assert.equal(pulled, `refused: ${reason}`);
    assert.deepEqual(shipped, { head: "", refused: reason, steps: "" });
    for (const target of targets) assert.notEqual(git(target, "rev-parse", "HEAD"), git(clone, "rev-parse", "HEAD"), "never merged or forced");
  });
}

test("any other failure is refused with what git said, by both", async () => {
  const { pulled, shipped } = await result("untracked");
  assert.match(shipped.refused, /^git pull failed: .*untracked working tree files would be overwritten/s);
  assert.equal(pulled, `refused: ${shipped.refused}`);
  assert.equal(shipped.head, "");
  const gone = await result("gone");
  assert.match(gone.shipped.refused, /^your checkout \S+ship is not a directory$/);
  assert.match(gone.pulled, /^refused: your checkout \S+pull is not a directory$/);
});

test("a repository's own step runs after a successful pull, and its words are the result's steps", async () => {
  const { shipped, clone, targets } = await result("stepShipped");
  const head = git(clone, "rev-parse", "HEAD");
  assert.deepEqual(shipped, { head, refused: "", steps: `marked ${head}` });
  assert.equal(readFileSync(`${targets[0]}.marker`, "utf8").trim(), head);
});

test("a refused pull stops the flow: the repository's step never runs", async () => {
  const { shipped, targets } = await result("stepRefused");
  assert.deepEqual(shipped, { head: "", refused: "your checkout has uncommitted changes in 1 file", steps: "" });
  assert.equal(existsSync(`${targets[0]}.marker`), false);
});
