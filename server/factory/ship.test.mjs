// Shipping: queued by the Ship button or a Ship schedule, run as the
// workflows' ship def (required: there is no fallback) with the commit to
// ship, and settled from its {status, commit, steps, reason} into the
// outcome the Floor, Activity and the schedule show.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { shipRunsDir } from "../core/ship-env.mjs";
import { driveShip, queueShip, settleShip, shipInfo } from "./ship.mjs";
import { updateInPlace } from "../core/recipe.mjs";

const HEAD = "c".repeat(40);

function fakeFactory({ defs = SERVED, descriptions = {} } = {}) {
  const factory = {
    baseBranch: "main",
    config: { workspace: "/work" },
    defParams: defs,
    defDescriptions: descriptions,
    store: {
      update(ref, recipe, options) { const target = updateInPlace((id) => this.getIssue?.(id), ref, recipe, options); this.saveIssue?.(target); return target; },
      draft(ref) { return typeof ref === "string" ? this.getIssue?.(ref) : ref; },
      state: { pull: null, active: [] },
      dispatches: [],
      saveState() {},
      logDispatch(entry) { factory.store.dispatches.push(entry); },
    },
    repo: { needsSync: () => false, head: () => HEAD, aheadCommits: () => [] },
    workers: { up: () => true, roleOf: () => "agent" },
    scheduled: [],
    dispatched: [],
    log() {},
    laneBusy: () => false,
    syncProblem: () => "",
    needsDef: (def) => def in factory.defParams,
    settleScheduled(entry, status, text) { factory.scheduled.push({ ...entry, status, text }); },
    async startSync(link) { factory.dispatched.push({ def: "sync", link }); },
    async dispatch(def, args, link) {
      factory.dispatched.push({ def, args, link });
      factory.store.state.active.push({ def, run_id: `r${factory.dispatched.length}`, ...link });
    },
  };
  return factory;
}

const SERVED = { ship: ["commit", "target", "branch"], sync: ["upstream", "branch", "feedback", "readings"] };

test("the button runs the ship def with the clone's head, on your checkout and branch, in the lane", async () => {
  const factory = fakeFactory();
  await queueShip(factory);
  await driveShip(factory);
  assert.deepEqual(factory.dispatched, [{ def: "ship", args: { commit: HEAD, target: "/work", branch: "main" }, link: { by: "human", lane: true, commit: HEAD } }]);
  assert.equal(factory.store.state.pull.pending, false);
  await driveShip(factory);
  assert.equal(factory.dispatched.length, 1, "one run, not one per tick");
});

test("workflows without a ship def ship nothing: no pull_into fallback, the ship stays queued", async () => {
  const factory = fakeFactory({ defs: { pull_into: ["target", "branch"] } });
  await queueShip(factory);
  await driveShip(factory);
  assert.deepEqual(factory.dispatched, []);
  assert.equal(factory.store.state.pull.pending, true);
  assert.deepEqual(shipInfo(factory), { def: "ship", description: "Runs the workflows' ship flow" });
});

test("the button's subtitle is the first line of the ship def's description", () => {
  const factory = fakeFactory({ descriptions: { ship: "Pulls and restarts the factory.\nHost def." } });
  assert.deepEqual(shipInfo(factory), { def: "ship", description: "Pulls and restarts the factory." });
});

test("a Ship schedule queues the same ship, and a second press while one waits changes nothing", async () => {
  const factory = fakeFactory();
  await queueShip(factory, { by: "cron", schedule: "ship" });
  await queueShip(factory, { by: "human" });
  assert.equal(factory.store.state.pull.schedule, "ship");
  await driveShip(factory);
  assert.deepEqual(factory.dispatched[0].link, { by: "cron", lane: true, commit: HEAD, schedule: "ship" });
});

test("a ship that needs your commits first syncs, then ships", async () => {
  let behind = true;
  const factory = fakeFactory();
  factory.repo.needsSync = () => behind;
  await queueShip(factory);
  await driveShip(factory);
  assert.deepEqual(factory.dispatched.map((entry) => entry.def), ["sync"]);
  assert.equal(factory.store.state.pull.pending, true);
  behind = false;
  factory.store.state.active = [];
  await driveShip(factory);
  assert.deepEqual(factory.dispatched.map((entry) => entry.def), ["sync", "ship"]);
});

test("a sync that stopped refuses the ship before it runs", async () => {
  const factory = fakeFactory();
  factory.syncProblem = () => "F2 conflicts in a.txt, and it could not be resolved";
  factory.repo.needsSync = () => true;
  await queueShip(factory);
  await driveShip(factory);
  assert.deepEqual(factory.dispatched, []);
  assert.equal(factory.store.state.pull.ok, false);
  assert.equal(factory.store.state.pull.refused, true);
  assert.match(factory.store.state.pull.error, /cannot take your new commits: F2 conflicts/);
});

const settled = async (def, status, resultText, text = "", link = {}) => {
  const factory = fakeFactory({ defs: SERVED });
  await settleShip(factory, { def, run_id: "r1", by: "human", ...link }, { result_text: resultText }, status, text);
  return factory;
};

const result = (fields) => JSON.stringify({ status: "shipped", commit: "abc1234def5678", steps: [], reason: "", ...fields });

test("shipped: the commit it shipped and what each step did, in the status and Activity", async () => {
  const factory = await settled("ship", "succeeded", result({ steps: ["restarted the factory", "pushed to origin", " "] }));
  const pull = factory.store.state.pull;
  assert.equal(pull.ok, true);
  assert.equal(pull.head, "abc1234def5678");
  assert.equal(pull.steps, "restarted the factory\npushed to origin");
  assert.equal(pull.pending, false);
  assert.deepEqual(factory.store.dispatches.map((entry) => [entry.kind, entry.note]), [["ship", "shipped to abc1234def: restarted the factory; pushed to origin"]]);
});

test("refused: nothing changed, with the flow's reason", async () => {
  const refused = await settled("ship", "succeeded", result({ status: "refused", reason: "your checkout has uncommitted changes" }));
  assert.equal(refused.store.state.pull.ok, false);
  assert.equal(refused.store.state.pull.refused, true);
  assert.equal(refused.store.state.pull.error, "your checkout has uncommitted changes");
  assert.equal(refused.store.dispatches[0].note, "ship refused: your checkout has uncommitted changes");
});

test("failed: a step the flow returned as failed, or a run that failed, is a failure, not a refusal", async () => {
  const step = await settled("ship", "succeeded", result({ status: "failed", steps: ["pulled"], reason: "the deploy timed out" }));
  assert.equal(step.store.state.pull.ok, false);
  assert.equal(step.store.state.pull.refused, false);
  assert.equal(step.store.dispatches[0].note, "ship failed: the deploy timed out");
  const failed = await settled("ship", "failed", "", "restart: the launcher is not running");
  assert.equal(failed.store.state.pull.refused, false);
  assert.equal(failed.store.dispatches[0].note, "ship failed: restart: the launcher is not running");
  assert.match((await settled("ship", "succeeded", "not json")).store.state.pull.error, /returned no JSON result/);
  assert.match((await settled("ship", "succeeded", result({ status: "pulled" }))).store.state.pull.error, /unknown status: pulled/);
  assert.match((await settled("ship", "succeeded", JSON.stringify({ head: "c2", refused: "", steps: "" }))).store.state.pull.error, /unknown status: none/, "the old result shape is not read as a ship");
});

test("a ship outcome does not keep a short ship_env value, and the ship journal is redacted", async () => {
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
  await settleShip(factory, { def: "ship", run_id: "r1", by: "human" }, {
    result_text: result({ commit: "abc1234def", steps: [`pushed ${short}`] }),
  }, "succeeded", `stderr ${secret}`);
  const dumped = JSON.stringify({ pull: factory.store.state.pull, notes: factory.store.dispatches, logged });
  assert.equal(dumped.includes(short), false);
  assert.equal(dumped.includes(secret), false);
  const journal = readFileSync(join(run, "run_summary.jsonl"), "utf8");
  assert.equal(journal.includes(short), false);
  assert.equal(journal.includes(secret), false);
});

test("a ship outcome does not keep a ship_env value in status, Activity or the log", async () => {
  const secret = "ship-secret-9f3a2c1b";
  const factory = fakeFactory({ defs: SERVED });
  factory.config.shipSecrets = [secret];
  const logged = [];
  factory.log = (line) => logged.push(line);
  await settleShip(factory, { def: "ship", run_id: "r1", by: "human" }, {
    result_text: result({ commit: "abc1234def", steps: [`pushed ${secret}`] }),
  }, "succeeded", `stderr ${secret}`);
  const dumped = JSON.stringify({ pull: factory.store.state.pull, notes: factory.store.dispatches, logged });
  assert.equal(dumped.includes(secret), false);
  assert.match(factory.store.state.pull.steps, /\[redacted\]/);
  assert.match(logged[0], /\[redacted\]/);
});

test("a Ship schedule records the outcome as its last run", async () => {
  const shipped = await settled("ship", "succeeded", result({ commit: "abc1234" }), "", { schedule: "ship", by: "cron" });
  assert.deepEqual(shipped.scheduled, [{ schedule: "ship", run_id: "r1", status: "succeeded", text: "shipped to abc1234" }]);
  assert.equal(shipped.store.state.pull.schedule, "ship");
  const refused = await settled("ship", "succeeded", result({ status: "refused", reason: "your checkout has uncommitted changes" }), "", { schedule: "ship", by: "cron" });
  assert.equal(refused.scheduled[0].status, "refused");
});
