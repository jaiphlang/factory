// A run cut off by a restart goes back in line instead of waiting for a
// human, a few times at most; an interrupted landing still waits for one.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { settleIntegrateRun } from "../server/factory/integrate-settle.mjs";
import { cutOffByFactory } from "../server/factory/cancel.mjs";
import { clearShutdownMarker, cutOffByShutdown, writeShutdownMarker } from "../server/factory/shutdown.mjs";
import { failIssue, needsAttention, requeueInterrupted, settle } from "../server/factory/settle.mjs";
import { updateInPlace } from "../server/core/recipe.mjs";

function fakeFactory() {
  const factory = {
    store: {
      update(ref, recipe, options) { const target = updateInPlace((id) => this.getIssue?.(id), ref, recipe, options); this.saveIssue?.(target); return target; },
      draft(ref) { return typeof ref === "string" ? this.getIssue?.(ref) : ref; },
      state: {},
      saveState() {},
      transition(issue, to, by, note) {
        issue.history.push({ from: issue.state, to, note });
        issue.state = to;
      },
    },
  };
  factory.cutOffByShutdown = (status, text) => cutOffByShutdown(factory, status, text);
  factory.cutOffByFactory = (entry) => cutOffByFactory(factory, entry);
  factory.failIssue = (issue, stage, message) => failIssue(factory, issue, stage, message);
  factory.needsAttention = (issue, from, message, note) => needsAttention(factory, issue, from, message, note);
  return factory;
}

const issue = (state) => ({ id: "I-0001", state, interruptions: 0, limit_retries: 0, history: [] });

test("an interrupted build goes back in line", async () => {
  const factory = fakeFactory();
  const building = issue("building");
  await requeueInterrupted(factory, building, "build", "The worker no longer knows this run.");
  assert.equal(building.state, "ready");
  assert.equal(building.interruptions, 1);
  assert.match(building.history[0].note, /interrupted by a restart; back in line/);
});

test("triage, agent review and Integrate go back to where they started", async () => {
  const factory = fakeFactory();
  const triaging = issue("triaging");
  await requeueInterrupted(factory, triaging, "triage", "gone");
  assert.equal(triaging.state, "queued");
  const merging = issue("merging");
  await requeueInterrupted(factory, merging, "check", "gone");
  assert.equal(merging.state, "approved", "Integrate takes it again");
  const stored = issue("merging");
  await requeueInterrupted(factory, stored, "merge", "gone"); // stored stage id
  assert.equal(stored.state, "approved");
});

test("after three interruptions in a row the issue waits for a human", async () => {
  const factory = fakeFactory();
  const building = issue("building");
  for (let round = 0; round < 3; round += 1) {
    await requeueInterrupted(factory, building, "build", "gone");
    building.state = "building";
  }
  await requeueInterrupted(factory, building, "build", "gone");
  assert.equal(building.state, "attention");
  assert.equal(building.failed_from, "ready");
});

test("an interrupted landing waits for a human", async () => {
  const factory = fakeFactory();
  const landing = issue("landing");
  await requeueInterrupted(factory, landing, "land", "gone");
  assert.equal(landing.state, "attention");
  assert.equal(landing.failed_from, "approved");
});

// Settles one run of `stage` through the real settle(), with a worker that
// reports the given run.
async function settleRun(stage, state, run, interruptions = 0, setup = () => {}, extra = {}) {
  const factory = fakeFactory();
  factory.config = { stateDir: mkdtempSync(join(tmpdir(), "interrupted-")) };
  setup(factory);
  const target = { ...issue(state), interruptions, runs: [] };
  factory.requeueInterrupted = (item, name, message) => requeueInterrupted(factory, item, name, message);
  factory.parseResult = () => {
    throw new Error("parsed");
  };
  factory.workers = { byRun: () => ({ getRun: async () => run }) };
  factory.store.removeActive = () => {};
  factory.store.getIssue = () => target;
  await settle(factory, { role: "agent", run_id: "r1", issue: target.id, stage, def: stage, ...extra });
  return target;
}

const EXITED = "The service process exited unexpectedly.";

test("an interrupted run requeues triage, build, the agent review and Integrate", async () => {
  for (const [stage, during, back] of [["triage", "triaging", "queued"], ["build", "building", "ready"], ["review", "reviewing", "built"]]) {
    const target = await settleRun(stage, during, { status: "interrupted", result_text: "" });
    assert.equal(target.state, back);
    assert.equal(target.interruptions, 1);
  }
  const factory = fakeFactory();
  const members = [{ ...issue("merging"), id: "I-1", runs: [], patch: { id: "p1" } }, { ...issue("merging"), id: "I-2", runs: [], patch: { id: "p2" } }];
  factory.store.getIssue = (id) => members.find((member) => member.id === id);
  factory.store.saveIssue = () => {};
  factory.requeueInterrupted = (item, name, message) => requeueInterrupted(factory, item, name, message);
  await settleIntegrateRun(factory, { run_id: "r1", def: "integrate", batch: ["I-1", "I-2"], patches: ["p1", "p2"], base_sha: "b" }, null, "interrupted", "gone");
  assert.deepEqual(members.map((member) => [member.state, member.interruptions]), [["approved", 1], ["approved", 1]]);
});

test("a failed run whose service process exited requeues", async () => {
  const target = await settleRun("build", "building", { status: "failed", result_text: EXITED });
  assert.equal(target.state, "ready");
  assert.equal(target.interruptions, 1);
});

test("the fourth interruption in a row and any landing wait for a human", async () => {
  const fourth = await settleRun("build", "building", { status: "interrupted", result_text: "" }, 3);
  assert.equal(fourth.state, "attention");
  const landing = await settleRun("land", "landing", { status: "interrupted", result_text: "" });
  assert.equal(landing.state, "attention");
  const landingExited = await settleRun("land", "landing", { status: "failed", result_text: EXITED });
  assert.equal(landingExited.state, "attention");
});

test("an ordinary failure still waits for a human", async () => {
  const target = await settleRun("build", "building", { status: "failed", result_text: "step check exited with code 1" });
  assert.equal(target.state, "attention");
  assert.equal(target.interruptions, 0);
});

test("a succeeded run that mentions the service exiting is not requeued", async () => {
  const target = await settleRun("build", "building", { status: "succeeded", result_text: EXITED });
  assert.notEqual(target.state, "ready");
  assert.equal(target.interruptions, 0);
});

const SIGINT = "run build terminated by signal SIGINT";

test("a run killed by SIGINT while the factory shuts down goes back in line", async () => {
  const target = await settleRun("build", "building", { status: "failed", result_text: SIGINT }, 0, (factory) => {
    factory.shuttingDown = true;
  });
  assert.equal(target.state, "ready");
  assert.equal(target.interruptions, 1);
  assert.equal(target.attention, undefined);
  assert.match(target.history[0].note, /interrupted by a restart; back in line/);
});

test("a signal-killed run on a fresh process with a restart marker goes back in line", async () => {
  let dir = "";
  const target = await settleRun("build", "building", { status: "failed", result_text: "run build terminated by signal SIGTERM" }, 0, (factory) => {
    dir = factory.config.stateDir;
    writeShutdownMarker(factory);
  });
  assert.equal(target.state, "ready");
  assert.equal(target.interruptions, 1);
  assert.ok(existsSync(join(dir, "restarting.json")), "settling leaves it; the tick clears it (shutdown-marker.test.mjs)");
  clearShutdownMarker({ config: { stateDir: dir } });
  assert.ok(!existsSync(join(dir, "restarting.json")));
  const cancelled = await settleRun("build", "building", { status: "cancelled", result_text: "" }, 0, (factory) => writeShutdownMarker(factory));
  assert.equal(cancelled.state, "ready");
});

test("a SIGINT kill with no shutdown and no marker still fails; a land stage waits", async () => {
  const target = await settleRun("build", "building", { status: "failed", result_text: SIGINT });
  assert.equal(target.state, "attention");
  assert.equal(target.interruptions, 0);
  const landing = await settleRun("land", "landing", { status: "failed", result_text: SIGINT }, 0, (factory) => {
    factory.shuttingDown = true;
  });
  assert.equal(landing.state, "attention");
});

const CANCELLED = { status: "cancelled", result_text: "cancelled" };

test("a cancel by the factory for another reason goes back in line; budget and human cancels settle as before", async () => {
  const by = (caller) => ({ cancelled_by: { caller, reason: "because" } });
  const released = await settleRun("build", "building", CANCELLED, 0, () => {}, by("factory"));
  assert.equal(released.state, "ready");
  assert.equal(released.interruptions, 1);
  const old = await settleRun("build", "building", CANCELLED, 0, () => {}, { cancelled_by: "factory" });
  assert.equal(old.state, "ready", "an old string entry is the caller");
  const budget = await settleRun("build", "building", CANCELLED, 0, () => {}, by("budget"));
  assert.equal(budget.state, "attention");
  assert.equal(budget.interruptions, 0);
  const human = await settleRun("build", "building", CANCELLED, 0, () => {}, by("human"));
  assert.equal(human.state, "attention");
  assert.match(human.history.at(-1).note, /cancelled by you/);
});

test("a cancel with no cancelled_by goes back in line with a logged warning, never a plain failure", async () => {
  const lines = [];
  const target = await settleRun("build", "building", CANCELLED, 0, (factory) => { factory.log = (line) => lines.push(line); });
  assert.equal(target.state, "ready");
  assert.equal(target.interruptions, 1);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /cancelled with no caller recorded/);
});
