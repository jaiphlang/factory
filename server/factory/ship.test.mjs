// Shipping: queued by the Ship button or a Ship schedule, run as the
// workflows' ship def or, without one, pull_into, and settled into the
// outcome the Floor, Activity and the schedule show.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { shipRunsDir } from "../core/ship-env.mjs";
import { driveShip, queueShip, settleShip, shipInfo } from "./ship.mjs";

function fakeFactory({ defs = { pull_into: ["target", "branch"] }, descriptions = {} } = {}) {
  const factory = {
    baseBranch: "main",
    config: { workspace: "/work" },
    defParams: defs,
    defDescriptions: descriptions,
    store: {
      state: { pull: null, active: [] },
      dispatches: [],
      saveState() {},
      logDispatch(entry) { factory.store.dispatches.push(entry); },
    },
    repo: { needsSync: () => false },
    scheduled: [],
    dispatched: [],
    log() {},
    laneBusy: () => false,
    syncProblem: () => "",
    conflictIssue: () => null,
    needsDef: (def) => def in factory.defParams,
    settleScheduled(entry, status, text) { factory.scheduled.push({ ...entry, status, text }); },
    async dispatch(def, args, link) {
      factory.dispatched.push({ def, args, link });
      factory.store.state.active.push({ def, run_id: `r${factory.dispatched.length}`, ...link });
    },
  };
  return factory;
}

const SERVED = { pull_into: ["target", "branch"], ship: ["target", "branch"] };

test("the button runs the ship def on your checkout and branch, in the lane", async () => {
  const factory = fakeFactory({ defs: SERVED });
  queueShip(factory);
  await driveShip(factory);
  assert.deepEqual(factory.dispatched, [{ def: "ship", args: { target: "/work", branch: "main" }, link: { by: "human", lane: true } }]);
  assert.equal(factory.store.state.pull.pending, false);
  await driveShip(factory);
  assert.equal(factory.dispatched.length, 1, "one run, not one per tick");
});

test("workflows without a ship def fall back to pull_into", async () => {
  const factory = fakeFactory();
  queueShip(factory);
  await driveShip(factory);
  assert.deepEqual(factory.dispatched.map((entry) => entry.def), ["pull_into"]);
  assert.equal(shipInfo(factory).def, "pull_into");
  assert.equal(shipInfo(factory).description, "Fast-forwards your checkout");
});

test("the button's subtitle is the first line of the ship def's description", () => {
  const factory = fakeFactory({ defs: SERVED, descriptions: { ship: "Pulls and restarts the factory.\nHost def, optional in contract.json." } });
  assert.deepEqual(shipInfo(factory), { def: "ship", description: "Pulls and restarts the factory." });
  factory.defDescriptions = {};
  assert.equal(shipInfo(factory).description, "Fast-forwards your checkout");
});

test("a Ship schedule queues the same ship, and a second press while one waits changes nothing", async () => {
  const factory = fakeFactory({ defs: SERVED });
  queueShip(factory, { by: "cron", schedule: "ship" });
  queueShip(factory, { by: "human" });
  assert.equal(factory.store.state.pull.schedule, "ship");
  await driveShip(factory);
  assert.deepEqual(factory.dispatched[0].link, { by: "cron", lane: true, schedule: "ship" });
});

test("shipping waits for the agent resolving a conflict instead of refusing", async () => {
  let conflict = { id: "I-0007" };
  const factory = fakeFactory({ defs: SERVED });
  Object.assign(factory, {
    syncProblem: () => (conflict ? "your main and the factory's commits change the same lines" : ""),
    conflictIssue: () => conflict,
  });
  factory.repo = { needsSync: () => Boolean(conflict) };
  queueShip(factory);
  await driveShip(factory);
  assert.equal(factory.store.state.pull.pending, true);
  assert.equal(factory.store.state.pull.waiting, "I-0007");
  assert.deepEqual(factory.dispatched, []);

  // The resolution landed: the clone has your commits, so shipping goes on.
  conflict = null;
  await driveShip(factory);
  assert.deepEqual(factory.dispatched.map((entry) => entry.def), ["ship"]);
});

test("a sync problem nobody is resolving refuses the ship before it runs", async () => {
  const factory = fakeFactory({ defs: SERVED });
  factory.syncProblem = () => "the clone has uncommitted changes";
  factory.repo = { needsSync: () => true };
  queueShip(factory);
  await driveShip(factory);
  assert.deepEqual(factory.dispatched, []);
  assert.equal(factory.store.state.pull.ok, false);
  assert.equal(factory.store.state.pull.refused, true);
  assert.match(factory.store.state.pull.error, /uncommitted changes/);
});

const settled = (def, status, resultText, text = "", link = {}) => {
  const factory = fakeFactory({ defs: SERVED });
  settleShip(factory, { def, run_id: "r1", by: "human", ...link }, { result_text: resultText }, status, text);
  return factory;
};

test("a ship shows the commit it shipped to and what the flow's steps did, in the status and Activity", () => {
  const factory = settled("ship", "succeeded", JSON.stringify({ head: "abc1234def5678", refused: "", steps: "restarted the factory\npushed to origin\n" }));
  const pull = factory.store.state.pull;
  assert.equal(pull.ok, true);
  assert.equal(pull.head, "abc1234def5678");
  assert.equal(pull.steps, "restarted the factory\npushed to origin");
  assert.equal(pull.pending, false);
  assert.deepEqual(factory.store.dispatches.map((entry) => [entry.kind, entry.note]), [["ship", "shipped to abc1234def: restarted the factory; pushed to origin"]]);
});

test("a refused pull is a refusal with its reason, whatever the def", () => {
  const refused = settled("ship", "succeeded", JSON.stringify({ head: "", refused: "your checkout has uncommitted changes", steps: "" }));
  assert.equal(refused.store.state.pull.ok, false);
  assert.equal(refused.store.state.pull.refused, true);
  assert.equal(refused.store.state.pull.error, "your checkout has uncommitted changes");
  assert.equal(refused.store.dispatches[0].note, "ship refused: your checkout has uncommitted changes");

  // pull_into refuses by failing.
  const fallback = settled("pull_into", "failed", "", "your checkout is on 'topic', not 'main'");
  assert.equal(fallback.store.state.pull.refused, true);
  assert.match(fallback.store.state.pull.error, /not 'main'/);
  assert.equal(settled("pull_into", "succeeded", JSON.stringify({ head: "c2" })).store.state.pull.head, "c2");
});

test("a ship run that fails is a failure, not a refusal: a step or the flow broke", () => {
  const failed = settled("ship", "failed", "", "restart: the launcher is not running");
  assert.equal(failed.store.state.pull.ok, false);
  assert.equal(failed.store.state.pull.refused, false);
  assert.equal(failed.store.dispatches[0].note, "ship failed: restart: the launcher is not running");
  const garbled = settled("ship", "succeeded", "not json");
  assert.match(garbled.store.state.pull.error, /returned no JSON result/);
});

test("a ship outcome does not keep a short ship_env value, and the ship journal is redacted", () => {
  const short = "s3cr";
  const secret = "ship-secret-9f3a2c1b";
  const state = mkdtempSync(join(tmpdir(), "factory-ship-settle-"));
  const run = join(shipRunsDir(state), "2026-11-20", "10-00-00-factory.jh");
  mkdirSync(run, { recursive: true });
  writeFileSync(join(run, "run.json"), JSON.stringify({ status: "succeeded" }));
  writeFileSync(join(run, "run_summary.jsonl"), `pushed ${short} with ${secret}\n`);
  const factory = fakeFactory({ defs: SERVED });
  factory.config.stateDir = state;
  factory.config.shipSecrets = [short, secret];
  const logged = [];
  factory.log = (line) => logged.push(line);
  settleShip(factory, { def: "ship", run_id: "r1", by: "human" }, {
    result_text: JSON.stringify({ head: "abc1234def", refused: "", steps: `pushed ${short}` }),
  }, "succeeded", `stderr ${secret}`);
  const dumped = JSON.stringify({ pull: factory.store.state.pull, notes: factory.store.dispatches, logged });
  assert.equal(dumped.includes(short), false);
  assert.equal(dumped.includes(secret), false);
  const journal = readFileSync(join(run, "run_summary.jsonl"), "utf8");
  assert.equal(journal.includes(short), false);
  assert.equal(journal.includes(secret), false);
});

test("a ship outcome does not keep a ship_env value in status, Activity or the log", () => {
  const secret = "ship-secret-9f3a2c1b";
  const factory = fakeFactory({ defs: SERVED });
  factory.config.shipSecrets = [secret];
  const logged = [];
  factory.log = (line) => logged.push(line);
  settleShip(factory, { def: "ship", run_id: "r1", by: "human" }, {
    result_text: JSON.stringify({ head: "abc1234def", refused: "", steps: `pushed ${secret}` }),
  }, "succeeded", `stderr ${secret}`);
  const dumped = JSON.stringify({ pull: factory.store.state.pull, notes: factory.store.dispatches, logged });
  assert.equal(dumped.includes(secret), false);
  assert.match(factory.store.state.pull.steps, /\[redacted\]/);
  assert.match(logged[0], /\[redacted\]/);
});

test("a Ship schedule records the outcome as its last run", () => {
  const shipped = settled("ship", "succeeded", JSON.stringify({ head: "abc1234", refused: "", steps: "" }), "", { schedule: "ship", by: "cron" });
  assert.deepEqual(shipped.scheduled, [{ schedule: "ship", run_id: "r1", status: "succeeded", text: "shipped to abc1234" }]);
  assert.equal(shipped.store.state.pull.schedule, "ship");
  const refused = settled("ship", "succeeded", JSON.stringify({ head: "", refused: "your checkout has uncommitted changes" }), "", { schedule: "ship", by: "cron" });
  assert.equal(refused.scheduled[0].status, "refused");
});
