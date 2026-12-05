// The chaos harness's own parts, without starting a factory: the seeded plan,
// the stand-in agent, the invariants and the command line. The run itself is
// `npm run chaos` (docs/chaos.md); it is too slow for this suite.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { chaosTitle, promptKind } from "../chaos/agent.mjs";
import { checkInvariants, exitCode, formatResults, INVARIANTS, LOG_PROBLEM, TERMINAL_STATES } from "../chaos/invariants.mjs";
import { agentFault, describePlan, makePlan, parseSeed } from "../chaos/plan.mjs";
import { containerReason, parseArgs, replayCommand } from "../chaos/run.mjs";
import { CLOSED } from "../server/core/recipe.mjs";
import { CLOSED_STATES } from "../server/factory/intake.mjs";

const home = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("the same seed makes the same plan, another seed another", () => {
  const a = makePlan(1234, { factories: 3, rounds: 6 });
  assert.deepEqual(makePlan(1234, { factories: 3, rounds: 6 }), a);
  assert.deepEqual(describePlan(makePlan(1234, { factories: 3, rounds: 6 })), describePlan(a));
  assert.notDeepEqual(describePlan(makePlan(1235, { factories: 3, rounds: 6 })), describePlan(a));
  assert.equal(a.rounds.length, 6);
  const keys = a.rounds.flatMap((round) => round.issues.map((issue) => issue.key));
  assert.equal(new Set(keys).size, keys.length, "issue keys are unique");
  for (const issue of a.rounds.flatMap((round) => round.issues)) assert.ok(a.factories.includes(issue.factory));
  assert.ok(a.rounds.some((round) => round.issues.some((issue) => issue.file === "SHARED.md")), "some issues edit the shared file");
});

test("the agent's faults depend on the seed and the call, not on when it happens", () => {
  const rates = { fail: 0.2, timeout: 0.1, slow: 0.1 };
  const call = { factory: "f1", kind: "build", key: "f1-r1-1", attempt: 1 };
  assert.equal(agentFault(7, rates, call), agentFault(7, rates, call));
  const faults = Array.from({ length: 400 }, (_, index) => agentFault(7, rates, { ...call, attempt: index + 1 }));
  for (const kind of ["fail", "timeout", "slow", ""]) assert.ok(faults.includes(kind), `some calls ${kind || "answer normally"}`);
  assert.equal(agentFault(7, { fail: 1, timeout: 0, slow: 0 }, call), "fail");
  assert.equal(agentFault(7, { fail: 0, timeout: 0, slow: 0 }, call), "");
});

test("the stand-in agent fails on cue, and a build appends its marker once", () => {
  const dir = mkdtempSync(join(tmpdir(), "chaos-agent-"));
  try {
    const task = join(dir, "task");
    mkdirSync(task);
    const run = (rates) => {
      writeFileSync(join(dir, "run.json"), JSON.stringify({ seed: 5, agent: rates, slowMs: 0, timeoutMs: 0, home, dir }));
      return spawnSync(process.execPath, [join(home, "chaos", "agent.mjs"), join(dir, "run.json"), "f1"], {
        input: `Task directory: ${task}\nTitle: chaos f1-r1-1 @SHARED.md\n<approved_plan>\nx\n</approved_plan>\n`,
        encoding: "utf8",
      });
    };
    const failing = run({ fail: 1, timeout: 0, slow: 0 });
    assert.equal(failing.status, 1);
    assert.match(failing.stderr, /injected agent failure/);
    for (let index = 0; index < 2; index += 1) assert.equal(run({ fail: 0, timeout: 0, slow: 0 }).status, 0);
    assert.equal(readFileSync(join(task, "SHARED.md"), "utf8"), "chaos-patch f1-r1-1\n");
    assert.match(readFileSync(join(dir, "agent.log"), "utf8"), /f1 build f1-r1-1 #1 fail\n.*f1 build f1-r1-1 #2\n/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the stand-in agent reads the kind of prompt and the issue from its title", () => {
  assert.equal(promptKind('- status: "planned", "split"'), "triage");
  assert.equal(promptKind('- status: "approve", "reject"'), "review");
  assert.equal(promptKind("<approved_plan>"), "build");
  assert.equal(promptKind("<merge_conflict>"), "conflict");
  assert.deepEqual(chaosTitle("<title>chaos f2-r3-1 @f2.md</title>\n- I-0001 chaos f1-r1-1 @SHARED.md"), { key: "f2-r3-1", file: "f2.md" });
  assert.equal(chaosTitle("<title>Adapt the workflows</title>"), null);
});

// A world where everything went right, for the checks below to break.
function healthy() {
  const issues = [{ id: "I-0002", title: "chaos f1-r1-1 @SHARED.md", state: "done" }, { id: "I-0003", title: "chaos f1-r2-1 @f1.md", state: "attention" }];
  return {
    final: true,
    filed: [{ factory: "f1", key: "f1-r1-1", id: "I-0002" }, { factory: "f1", key: "f1-r2-1", id: "I-0003" }],
    factories: [{ name: "f1", reads: [{ issues, inFlight: [] }, { issues, inFlight: [] }] }],
    markers: { origin: ["chaos-patch f1-r1-1", "chaos-commit origin-r1"], f1: ["chaos-patch f1-r1-1", "chaos-commit origin-r1"] },
    integrated: { f1: true },
    independent: [{ key: "origin-r1", sha: "a".repeat(40), reachable: true }],
    originSteps: [{ from: "a".repeat(40), to: "b".repeat(40), forward: true }],
    samples: [{ factory: "f1", building: 2, agents: 4, maxAgents: 4, lane: 1, maxParallel: 2, used: 10, limit: 200 }],
  };
}

const failing = (snapshot) => checkInvariants(snapshot).filter((result) => !result.ok).map((result) => result.id);

test("a healthy world passes every invariant", () => {
  const results = checkInvariants(healthy());
  assert.deepEqual(results.map((result) => result.id), INVARIANTS.map((invariant) => invariant.id));
  assert.equal(exitCode(results), 0);
  assert.ok(formatResults(results).every((line) => line.startsWith("  PASS")));
});

test("a deliberately broken invariant is reported and fails the run", () => {
  const broken = [...INVARIANTS, { id: "broken", title: "a check that always fails", check: () => ["broken on purpose"] }];
  const results = checkInvariants(healthy(), broken);
  assert.equal(exitCode(results), 1);
  const lines = formatResults(results);
  assert.ok(lines.includes("  FAIL a check that always fails"));
  assert.ok(lines.includes("       broken on purpose"));
});

test("each invariant catches the fault it is about", () => {
  const twice = healthy();
  twice.markers.origin.push("chaos-patch f1-r1-1");
  assert.deepEqual(failing(twice), ["once"]);

  const lost = healthy();
  for (const read of lost.factories[0].reads) read.issues = read.issues.slice(1);
  assert.ok(failing(lost).includes("kept"));

  const orphan = healthy();
  orphan.final = false;
  orphan.factories[0].reads = [0, 1].map(() => ({ issues: [{ id: "I-0002", state: "landing" }, { id: "I-0003", state: "building" }], inFlight: [{ issue: "I-0003" }] }));
  assert.deepEqual(failing(orphan), ["owned"]);
  // A stage that was only starting in the first read is not an orphan.
  orphan.factories[0].reads[1] = { issues: [{ id: "I-0002", state: "done" }, { id: "I-0003", state: "building" }], inFlight: [{ issue: "I-0003" }] };
  assert.deepEqual(failing(orphan), []);

  const unpushed = healthy();
  unpushed.markers.origin = ["chaos-commit origin-r1"];
  assert.deepEqual(failing(unpushed), ["landed"]);
  unpushed.integrated.f1 = false;
  assert.deepEqual(failing(unpushed), [], "a clone not pushed yet is not a loss");

  const overwritten = healthy();
  overwritten.markers.origin = ["chaos-patch f1-r1-1"];
  assert.deepEqual(failing(overwritten), ["independent"]);

  const forced = healthy();
  forced.originSteps[0].forward = false;
  assert.deepEqual(failing(forced), ["forward"]);

  const stuck = healthy();
  for (const read of stuck.factories[0].reads) read.issues[1] = { ...read.issues[1], state: "reviewed" };
  assert.deepEqual(failing(stuck), ["settled"]);
  stuck.final = false;
  assert.deepEqual(failing(stuck), [], "between rounds an issue may still be on its way");

  const reopened = healthy();
  reopened.closed = [{ factory: "f1", id: "I-0002", state: "done" }];
  assert.deepEqual(failing(reopened), []);
  for (const read of reopened.factories[0].reads) read.issues[0] = { ...read.issues[0], state: "landing" };
  assert.ok(failing(reopened).includes("closed"), "a done issue seen running again");

  const noisy = healthy();
  noisy.logs = { f1: ["ledger: a write asked for at settle.mjs:12 is not awaited (docs/ledger-store.md)"] };
  assert.deepEqual(failing(noisy), ["logged"]);
  noisy.final = false;
  assert.deepEqual(failing(noisy), [], "the logs are read at the end");
  assert.ok(LOG_PROBLEM.test("TypeError: Cannot read properties of undefined"));
  assert.equal(LOG_PROBLEM.test("tick failed: Connection terminated unexpectedly"), false, "a write the dropped database failed is the world, not a bug");

  const over = healthy();
  over.samples.push({ factory: "f1", building: 3, agents: 5, maxAgents: 4, lane: 2, writers: 2, maxParallel: 2, used: 201, limit: 200 });
  assert.deepEqual(failing(over), ["limits"]);
  assert.equal(checkInvariants(over).find((result) => result.id === "limits").problems.length, 5);
  const shipBesideIntegrate = healthy();
  shipBesideIntegrate.samples.push({ factory: "f1", building: 0, agents: 1, maxAgents: 4, lane: 1, writers: 1, maxParallel: 2, used: 10, limit: 200 });
  assert.deepEqual(failing(shipBesideIntegrate), [], "a ship beside an Integrate is one lane run and one writer");
});

test("terminal states are the factory's closed states", () => {
  assert.deepEqual(TERMINAL_STATES, CLOSED_STATES);
  assert.deepEqual(CLOSED, CLOSED_STATES, "the store refuses a late move out of the same states");
});

test("the command line replays a seed and skips inside a container", () => {
  assert.deepEqual(parseArgs(["--seed", "9", "--rounds", "2", "--force"]), { plan: false, keep: false, force: true, help: false, seed: 9, rounds: 2 });
  assert.throws(() => parseArgs(["--seed", "x"]), /whole number/);
  assert.throws(() => parseArgs(["--rounds", "0"]), /at least 1/);
  assert.throws(() => parseArgs(["--bogus"]), /unknown argument/);
  assert.equal(parseSeed("4294967295"), 4294967295);
  assert.equal(replayCommand(9, { rounds: 2, factories: 3 }), "npm run chaos -- --seed 9 --rounds 2");

  const none = { exists: () => false, read: () => "0::/\n" };
  assert.equal(containerReason(none), "");
  assert.match(containerReason({ ...none, exists: (path) => path === "/.dockerenv" }), /dockerenv/);
  assert.match(containerReason({ ...none, read: () => "12:pids:/docker/abc\n" }), /cgroup/);

  const plan = (seed) => execFileSync(process.execPath, [join(home, "chaos", "run.mjs"), "--seed", seed, "--plan"], { encoding: "utf8" });
  assert.equal(plan("77"), plan("77"));
  assert.match(plan("77"), /^chaos: seed 77, 3 factories, 5 rounds\nchaos: replay with: npm run chaos -- --seed 77\nround 1: /);
});
