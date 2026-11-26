// An agent that tries a workflow as the build prompt tells it starts a run
// of its own outside the factory's runs directory, under a new run id. A
// plain `jaiph run` inherits JAIPH_RUNS_DIR from the agent's prompt, and
// JAIPH_RUN_ID with it, which the runner takes when set. That is why the
// prompt forbids it and why the factory looks a run up by more than its id
// (server/factory/run-dir.mjs).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const HOME = fileURLToPath(new URL("..", import.meta.url));
const JAIPH = process.env.FACTORY_JAIPH ?? "jaiph";

const runIdOf = (dir) => JSON.parse(readFileSync(join(dir, "run_summary.jsonl"), "utf8").split("\n")[0]).run_id;
const runDirs = (runs) => readdirSync(runs).flatMap((date) => readdirSync(join(runs, date)).map((name) => join(runs, date, name)));

// The rules every builder prompt carries (build.jh's builder_rules).
function builderRules() {
  return /const builder_rules = """\n([\s\S]*?)\n"""/.exec(readFileSync(join(HOME, "flows", "steps", "build.jh"), "utf8"))[1];
}

// Runs a def whose prompt is the builder rules, answered by a stand-in
// agent that tries nested.jh: with the command the rules give (`plain`
// false), or with a plain `jaiph run`. Returns the factory's runs
// directory, the directory the nested run wrote, and the JAIPH_RUN_ID the
// agent had and the one the nested command got ("none" when unset).
function agentTries(plain) {
  const root = mkdtempSync(join(tmpdir(), "nested-runs-"));
  const runs = join(root, "runs");
  const file = (name) => join(root, name);
  writeFileSync(file("nested.jh"), "script where = '''\n  echo \"$JAIPH_RUN_DIR\" > \"$1\"\n'''\n\nexport def main(out) {\n  where(out)\n}\n");
  // As in build.jh: the rules are a const the prompt interpolates.
  writeFileSync(file("factory.jh"), `const builder_rules = """\n${builderRules()}\n"""\n\nexport def main() {\n  const answer = prompt """\n    \${builder_rules}\n  """\n  log "\${answer}"\n}\n`);
  writeFileSync(file("agent.sh"), [
    "#!/bin/sh",
    `export PATH="${process.env.PATH}"`,
    plain ? "cat >/dev/null; prefix=" : "prefix=$(grep -o 'env -u JAIPH_RUN_ID .*jaiph run' | sed 's/jaiph run$//')",
    `echo "\${JAIPH_RUN_ID:-none}" > '${file("agent-id")}'`,
    `eval "$prefix sh -c 'echo \\\${JAIPH_RUN_ID:-none}'" > '${file("nested-id")}'`,
    `eval "$prefix ${JAIPH} run '${file("nested.jh")}' '${file("where")}'" >/dev/null 2>&1`,
    "echo tried",
  ].join("\n"));
  chmodSync(file("agent.sh"), 0o755);
  const result = spawnSync(JAIPH.split(" ")[0], [...JAIPH.split(" ").slice(1), "run", file("factory.jh")], {
    cwd: root, encoding: "utf8", env: { ...process.env, JAIPH_RUNS_DIR: runs, JAIPH_AGENT_BACKEND: "cursor", JAIPH_AGENT_COMMAND: file("agent.sh") },
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const read = (name) => readFileSync(file(name), "utf8").trim();
  return { runs, nested: read("where"), agentRunId: read("agent-id"), nestedRunId: read("nested-id") };
}

test("the build prompt's way to try a workflow runs it outside the factory's runs directory, with no inherited run id", () => {
  assert.match(builderRules(), /never a plain jaiph run/i);
  const { runs, nested, agentRunId, nestedRunId } = agentTries(false);
  const [dispatched, ...others] = runDirs(runs);
  assert.equal(agentRunId, runIdOf(dispatched), "the agent's prompt has the dispatched run's id");
  assert.equal(nestedRunId, "none", "the command it is told to use drops it");
  assert.deepEqual(others, [], "only the dispatched run is in the factory's runs directory");
  assert.ok(nested && !nested.startsWith(runs), `the nested run is elsewhere: ${nested}`);
  assert.notEqual(runIdOf(nested), runIdOf(dispatched), "it has a run id of its own");
});

test("a plain jaiph run from an agent inherits the run id and lands in the factory's runs directory", () => {
  const { runs, nested, agentRunId, nestedRunId } = agentTries(true);
  assert.equal(nestedRunId, agentRunId);
  assert.ok(nested.startsWith(runs));
  assert.equal(runDirs(runs).length, 2);
});
