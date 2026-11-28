// The newer-release notice over the real API: /api/status serves it from
// memory (no git, no request), Update and Cancel update are routes, a
// refusal carries the plain reason, and the demo makes no release check.

import assert from "node:assert/strict";
import { test } from "node:test";

import { ReleaseWatch } from "../server/workspace/index.mjs";
import { api, app, useFactory } from "./harness.mjs";

useFactory();

test("the demo makes no release check, and the status has no update", async () => {
  assert.equal(app.config.demo, true);
  assert.equal(app.factory.releaseWatch, undefined);
  assert.equal((await api("/api/status")).json.update, null);
});

test("/api/status serves the release from memory and never calls git", async () => {
  let gitCalls = 0;
  const watch = new ReleaseWatch({ home: "/nowhere", version: "0.1.0", supervised: false, timers: false, git: () => { gitCalls += 1; throw new Error("git on the request path"); }, fetch: () => { throw new Error("request on the request path"); } });
  Object.assign(watch, { release: { version: "0.2.0", tag: "v0.2.0", notes: "- New.", url: "https://github.com/jaiphlang/factory/releases/tag/v0.2.0" }, kind: "release" });
  app.factory.releaseWatch = watch;
  try {
    const { update } = (await api("/api/status")).json;
    assert.equal(update.version, "0.2.0");
    assert.equal(update.notes, "- New.");
    assert.equal(update.can_update, false);
    assert.match(update.blocker, /jaiph-factory start/);
    assert.equal(gitCalls, 0);
  } finally {
    delete app.factory.releaseWatch;
  }
});

test("Update is refused with the reason when off; with it on it waits, and Cancel update stops the wait", async () => {
  const snapshot = { version: "0.2.0", tag: "v0.2.0", url: "u", notes: "", current: "0.1.0", install: "release", can_update: false, blocker: "The update cannot be verified: gh is not installed, so its attestation cannot be verified.", summary: "", manual_steps: [] };
  app.factory.releaseWatch = { snapshot: () => snapshot, refreshInstall() {}, stop() {} };
  try {
    const refused = await api("/api/update", {});
    assert.equal(refused.status, 409);
    assert.match(refused.json.error, /gh is not installed/);

    Object.assign(snapshot, { can_update: true, blocker: null });
    app.store.state.active.push({ run_id: "held", def: "stand-in" });
    const queued = await api("/api/update", {});
    assert.equal(queued.status, 200);
    assert.notEqual(queued.json.update.waiting, null);
    assert.equal((await api("/api/status")).json.update.waiting !== null, true);
    const cancelled = await api("/api/update/cancel", {});
    assert.equal(cancelled.json.update.waiting, null);
  } finally {
    app.store.state.active = app.store.state.active.filter((entry) => entry.run_id !== "held");
    app.factory.updateWait = null;
    delete app.factory.releaseWatch;
  }
});
