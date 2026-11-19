// The Cursor fallback: agent work goes to Cursor only while the Claude usage
// gate holds, triage's model choice is mapped to Cursor names, and a Cursor
// limit pauses Cursor without touching the Claude reading.

import assert from "node:assert/strict";
import { test } from "node:test";

import { cursorArgs, fallback, settleCursor, usage, usageAllows } from "../server/factory/usage.mjs";

const MINUTE = 60 * 1000;

function fakeFactory({ claudeOk = false, mode = "cursor", login = true, cursor = null, readAgo = 2 * MINUTE } = {}) {
  const now = Date.parse("2026-11-19T12:00:00Z");
  const factory = {
    now,
    backend: "claude",
    started: 0,
    dispatched: [],
    logged: [],
    policy: { usage_gate: true, usage_threshold: 90, fallback: mode, fallback_models: { sonnet: "gpt-5", opus: "" } },
    store: {
      state: {
        usage: { at: new Date(now - readAgo).toISOString(), ok: claudeOk, session: claudeOk ? 10 : 95, week: 20 },
        active: [],
        cursor,
      },
      saveState() {},
    },
    workers: {
      cursorLogin: () => (login ? { ok: true, detail: "" } : { ok: false, detail: "not logged in" }),
      startFallback: async () => { factory.started += 1; },
    },
    log: (line) => factory.logged.push(line),
    dispatch: async (def) => { factory.dispatched.push(def); },
  };
  factory.usage = (at) => usage(factory, at);
  factory.fallback = (at) => fallback(factory, at);
  factory.refreshUsage = async () => {};
  return factory;
}

test("Claude takes the work while it has room, even with the fallback on", async () => {
  const factory = fakeFactory({ claudeOk: true });
  assert.equal(await usageAllows(factory, factory.now), "claude");
  assert.equal(factory.started, 0);
  assert.equal(factory.fallback(factory.now).state, "ready");
});

test("held Claude work goes to Cursor, and Claude usage is still read", async () => {
  const factory = fakeFactory({ readAgo: 11 * MINUTE });
  assert.equal(await usageAllows(factory, factory.now), "cursor");
  assert.equal(factory.started, 1);
  assert.deepEqual(factory.dispatched, ["claude_usage"]);
  factory.backend = "cursor";
  assert.equal(factory.fallback(factory.now).state, "in_use");
  assert.equal(await usageAllows(factory, factory.now), "cursor", "Cursor keeps the work while Claude is held");
});

test("with the fallback off, or Cursor not logged in, held work waits", async () => {
  const off = fakeFactory({ mode: "off" });
  assert.equal(await usageAllows(off, off.now), false);
  assert.equal(off.fallback(off.now).state, "off");
  const loggedOut = fakeFactory({ login: false });
  assert.equal(await usageAllows(loggedOut, loggedOut.now), false);
  assert.equal(loggedOut.fallback(loggedOut.now).state, "unavailable");
});

test("a Cursor limit pauses Cursor for 30 minutes and leaves the Claude reading alone", async () => {
  const factory = fakeFactory();
  const claude = factory.store.state.usage;
  settleCursor(factory, "failed", "Error: You've hit your usage limit for this month");
  assert.equal(factory.store.state.usage, claude);
  const paused = factory.fallback(Date.now());
  assert.equal(paused.state, "paused");
  assert.equal(await usageAllows(factory, Date.now()), false);
  assert.equal(factory.fallback(Date.now() + 31 * MINUTE).state, "ready");
});

test("an ordinary Cursor failure does not pause Cursor", () => {
  const factory = fakeFactory();
  settleCursor(factory, "failed", "the check command failed");
  assert.equal(factory.fallback(factory.now).state, "ready");
});

test("triage's model choice is mapped to the Cursor names, or left to Cursor", () => {
  const factory = fakeFactory();
  assert.deepEqual(cursorArgs(factory, { id: "I-1", model: "sonnet" }), { id: "I-1", model: "gpt-5" });
  assert.deepEqual(cursorArgs(factory, { id: "I-1", model: "opus" }), { id: "I-1", model: "" });
  assert.deepEqual(cursorArgs(factory, { id: "I-1" }), { id: "I-1" });
});
