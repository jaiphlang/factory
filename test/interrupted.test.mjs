// A run cut off by a restart goes back in line instead of waiting for a
// human, a few times at most; an interrupted landing still waits for one.

import assert from "node:assert/strict";
import { test } from "node:test";

import { failIssue, needsAttention, requeueInterrupted } from "../server/factory/settle.mjs";

function fakeFactory() {
  const factory = {
    store: {
      state: {},
      saveState() {},
      transition(issue, to, by, note) {
        issue.history.push({ from: issue.state, to, note });
        issue.state = to;
      },
    },
  };
  factory.failIssue = (issue, stage, message) => failIssue(factory, issue, stage, message);
  factory.needsAttention = (issue, from, message, note) => needsAttention(factory, issue, from, message, note);
  return factory;
}

const issue = (state) => ({ id: "I-0001", state, interruptions: 0, limit_retries: 0, history: [] });

test("an interrupted build goes back in line", () => {
  const factory = fakeFactory();
  const building = issue("building");
  requeueInterrupted(factory, building, "build", "The worker no longer knows this run.");
  assert.equal(building.state, "ready");
  assert.equal(building.interruptions, 1);
  assert.match(building.history[0].note, /interrupted by a restart; back in line/);
});

test("triage and review & merge go back to where they started", () => {
  const factory = fakeFactory();
  const triaging = issue("triaging");
  requeueInterrupted(factory, triaging, "triage", "gone");
  assert.equal(triaging.state, "queued");
  const merging = issue("merging");
  requeueInterrupted(factory, merging, "merge", "gone");
  assert.equal(merging.state, "built");
});

test("after three interruptions in a row the issue waits for a human", () => {
  const factory = fakeFactory();
  const building = issue("building");
  for (let round = 0; round < 3; round += 1) {
    requeueInterrupted(factory, building, "build", "gone");
    building.state = "building";
  }
  requeueInterrupted(factory, building, "build", "gone");
  assert.equal(building.state, "attention");
  assert.equal(building.failed_from, "ready");
});

test("an interrupted landing waits for a human", () => {
  const factory = fakeFactory();
  const landing = issue("landing");
  requeueInterrupted(factory, landing, "land", "gone");
  assert.equal(landing.state, "attention");
  assert.equal(landing.failed_from, "approved");
});
