// The usage reading stays fresh while agents work: a reading older than five
// minutes is refreshed in the background, without holding work.

import assert from "node:assert/strict";
import { test } from "node:test";

import { refreshUsage, usage, usageAllows } from "../server/factory/usage.mjs";

const MINUTE = 60 * 1000;

function fakeFactory({ readAgo, ok = true, probing = false, enabled = true }) {
  const now = Date.parse("2026-11-17T12:00:00Z");
  const dispatched = [];
  const factory = {
    now,
    dispatched,
    policy: { usage_gate: enabled, usage_threshold: 90 },
    store: {
      state: {
        usage: readAgo === null ? null : { at: new Date(now - readAgo).toISOString(), ok, session: 10, week: 20 },
        active: probing ? [{ def: "claude_usage" }] : [],
      },
    },
    log: () => {},
    dispatch: async (def) => {
      dispatched.push(def);
    },
  };
  factory.usage = (at) => usage(factory, at);
  factory.refreshUsage = (at) => refreshUsage(factory, at);
  return factory;
}

test("a reading older than five minutes is refreshed without holding work", async () => {
  const factory = fakeFactory({ readAgo: 6 * MINUTE });
  assert.equal(await usageAllows(factory, factory.now), "claude");
  assert.deepEqual(factory.dispatched, ["claude_usage"]);
});

test("a recent reading is not read again", async () => {
  const factory = fakeFactory({ readAgo: 2 * MINUTE });
  assert.equal(await usageAllows(factory, factory.now), "claude");
  await refreshUsage(factory, factory.now);
  assert.deepEqual(factory.dispatched, []);
});

test("no second probe while one is running, and none when the gate is off", async () => {
  const running = fakeFactory({ readAgo: 6 * MINUTE, probing: true });
  await refreshUsage(running, running.now);
  assert.deepEqual(running.dispatched, []);
  const off = fakeFactory({ readAgo: 60 * MINUTE, enabled: false });
  await refreshUsage(off, off.now);
  assert.deepEqual(off.dispatched, []);
});

test("a busy worker does not stop other work from starting", async () => {
  class WorkerBusy extends Error {}
  const factory = fakeFactory({ readAgo: 6 * MINUTE });
  factory.dispatch = async () => {
    throw new WorkerBusy("busy");
  };
  assert.equal(await usageAllows(factory, factory.now), "claude");
});
