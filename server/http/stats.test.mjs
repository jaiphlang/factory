import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { csvLine } from "../core/csv.mjs";
import { createHandler } from "./index.mjs";
import { resetStatsCache, setStatsNow } from "./stats.mjs";
import { Store } from "../ledger/index.mjs";

const dir = mkdtempSync(join(tmpdir(), "stats-api-"));
const store = new Store(dir);
const git = { calls: 0 };
const repo = {
  head() { git.calls += 1; throw new Error("git must not run"); },
  ahead() { git.calls += 1; return 0; },
  aheadLog() { git.calls += 1; return []; },
};
const config = { host: "127.0.0.1", port: 0, publicHosts: [], token: "" };
const handler = createHandler({ config, store, repo }, { webDir: dir });
const server = createServer(handler);

function writeLogs(dispatch, runs, history) {
  const header = (columns) => csvLine(columns);
  writeFileSync(join(dir, "dispatch.csv"), [
    header(["at", "kind", "def", "run_id", "issue", "stage", "schedule", "connector", "by", "note"]),
    ...dispatch.map((row) => csvLine(row)),
  ].join(""));
  writeFileSync(join(dir, "runs.csv"), [
    header(["at", "issue", "run_id", "def", "status"]),
    ...runs.map((row) => csvLine(row)),
  ].join(""));
  writeFileSync(join(dir, "history.csv"), [
    header(["at", "issue", "from", "to", "by", "note"]),
    ...history.map((row) => csvLine(row)),
  ].join(""));
}

async function get(path) {
  const response = await fetch(`http://127.0.0.1:${config.port}${path}`);
  return { status: response.status, json: await response.json() };
}

before(async () => {
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  config.port = server.address().port;
});
after(() => server.close());

test("two requests inside a minute reuse the cache, and the handler does not run git", async () => {
  resetStatsCache();
  git.calls = 0;
  let now = Date.parse("2026-01-02T12:00:00.000Z");
  setStatsNow(() => now);
  writeLogs(
    [["2026-01-02T11:00:00.000Z", "run", "triage", "r1", "I-1", "triage", "", "", "factory", ""]],
    [
      ["2026-01-02T11:00:00.000Z", "I-1", "r1", "triage", "running"],
      ["2026-01-02T11:10:00.000Z", "I-1", "r1", "triage", "succeeded"],
    ],
    [
      ["2026-01-02T10:00:00.000Z", "I-1", "", "queued", "human", "created from human"],
      ["2026-01-02T11:30:00.000Z", "I-1", "approved", "done", "factory", "landed"],
    ],
  );
  const first = await get("/api/stats?hours=24");
  assert.equal(first.status, 200);
  assert.equal(first.json.runs.length, 1);
  assert.equal(first.json.runs[0].n, 1);
  assert.equal(first.json.e2e.landed, 1);
  writeLogs([], [], []);
  const second = await get("/api/stats?hours=24");
  assert.equal(second.status, 200);
  assert.deepEqual(second.json, first.json);
  assert.equal(git.calls, 0);
  now += 30_000;
  const third = await get("/api/stats?hours=24");
  assert.deepEqual(third.json, first.json);
  now += 60_000;
  const fresh = await get("/api/stats?hours=24");
  assert.equal(fresh.json.runs.length, 0);
  assert.equal(fresh.json.e2e.landed, 0);
  assert.equal(git.calls, 0);
  setStatsNow();
});
