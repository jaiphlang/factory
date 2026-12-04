// A factory stop or restart leaves a marker so the runs it killed go back in
// line, on this process or the next; the first full settle clears it.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { start } from "../server/main.mjs";
import { repo, settings, sleep, useFactory } from "./harness.mjs";

useFactory();

const dirs = [];
async function startOne() {
  const state = mkdtempSync(join(tmpdir(), "factory-e2e-marker-"));
  dirs.push(state);
  const config = join(state, "factory.json");
  writeFileSync(config, JSON.stringify({ check: "true" }));
  const app = await start({ ...process.env, ...settings, FACTORY_WORKSPACE: repo, FACTORY_STATE: state, FACTORY_CONFIG: config, FACTORY_PROJECT: "marker-project" });
  return { app, state, marker: join(app.config.stateDir, "restarting.json") };
}
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const SIGINT = "run build terminated by signal SIGINT";

test("stop writes the marker before the workers stop, and a run it killed goes back in line", async () => {
  const { app, marker } = await startOne();
  await app.factory.setPaused(true);
  const stopping = app.stop();
  assert.ok(app.factory.shuttingDown);
  assert.ok(existsSync(marker), "written synchronously by stop");
  await stopping;
  assert.ok(existsSync(marker));
});

test("a fresh process settles the killed run with the marker present and clears it afterwards", async () => {
  const first = await startOne();
  await first.app.stop();
  assert.ok(existsSync(first.marker));
  const second = await start({ ...process.env, ...settings, FACTORY_WORKSPACE: repo, FACTORY_STATE: first.state, FACTORY_CONFIG: join(first.state, "factory.json"), FACTORY_PROJECT: "marker-project" });
  try {
    assert.ok(existsSync(first.marker), "present when the new process starts");
    for (let waited = 0; existsSync(first.marker) && waited < 20000; waited += 100) await sleep(100);
    assert.ok(!existsSync(first.marker), "cleared after the startup settles");
  } finally {
    await second.stop();
  }
});

test("prepareRestart writes the marker", async () => {
  const { app, marker } = await startOne();
  try {
    for (let waited = 0; existsSync(marker) && waited < 20000; waited += 100) await sleep(100);
    app.factory.config.supervised = true;
    await app.factory.prepareRestart();
    assert.ok(existsSync(marker));
  } finally {
    await app.stop();
  }
});

test("the marker waits while a run's worker is not running", async () => {
  const { app, marker } = await startOne();
  try {
    await app.factory.setPaused(true);
    app.factory.startupSettled = false;
    app.factory.writeShutdownMarker();
    app.store.state.active.push({ role: "agent", run_id: "r9", issue: "I-9", stage: "build", def: "build" });
    const worker = app.factory.workers.byRun;
    app.factory.workers.byRun = () => ({ running: false });
    await sleep(600);
    assert.ok(existsSync(marker), "kept: the run was not settled");
    app.factory.workers.byRun = worker;
    app.store.state.active.pop();
    for (let waited = 0; existsSync(marker) && waited < 20000; waited += 100) await sleep(100);
    assert.ok(!existsSync(marker));
  } finally {
    await app.stop();
  }
});

test("a run killed by SIGINT after stop is requeued by the stopping process", async () => {
  const { app } = await startOne();
  await app.factory.setPaused(true);
  const issue = await app.store.createIssue({ title: "Cut off", body: "x", state: "building" });
  const entry = { role: "agent", run_id: "r9", issue: issue.id, stage: "build", def: "build" };
  await app.store.addActive(entry);
  await app.stop();
  app.factory.workers = { byRun: () => ({ running: true, getRun: async () => ({ status: "failed", result_text: SIGINT }) }) };
  await app.factory.settle(entry);
  const after = app.store.getIssue(issue.id);
  assert.equal(after.state, "ready");
  assert.equal(after.interruptions, 1);
  assert.match(after.history.at(-1).note, /interrupted by a restart; back in line/);
});
