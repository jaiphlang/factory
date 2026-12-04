import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { Store } from "../ledger/index.mjs";
import { id, touches, up } from "./0001-proposed.mjs";

const dirs = [];
const fixture = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "0001-proposed");
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function stage() {
  const state = mkdtempSync(join(tmpdir(), "m0001-"));
  dirs.push(state);
  cpSync(join(fixture, "ledger"), join(state, "ledger"), { recursive: true });
  return state;
}

test("proposed issues move to triage, a workflow edit to build, and a second run changes nothing", async () => {
  assert.equal(id, "0001-proposed");
  assert.deepEqual(touches, ["ledger"]);
  const ledger = join(stage(), "ledger");
  const kept = readFileSync(join(ledger, "issues", "I-0004.md"), "utf8");
  const settings = readFileSync(join(ledger, "state.json"), "utf8");
  const store = new Store(ledger, { migrating: true });
  await up({ store });
  assert.equal(store.getIssue("I-0001").state, "queued");
  assert.equal(store.getIssue("I-0002").state, "queued");
  assert.equal(store.getIssue("I-0002").external.trusted, false, "an untrusted import stays untrusted");
  assert.equal(store.getIssue("I-0003").state, "ready", "a workflow edit has no triage");
  // Loading drops an old severity onto priority, one field row, before the migration runs.
  const states = (issue) => issue.history.filter((entry) => !entry.field).map((entry) => [entry.from, entry.to, entry.by]);
  const stateLog = async (issueId) => (await store.logRows("history")).filter((row) => row.issue === issueId && !row.note.startsWith("priority ")).map((row) => row.to);
  assert.deepEqual(states(store.getIssue("I-0001")), [["", "proposed", "factory"], ["proposed", "queued", "factory"]]);
  assert.match(store.getIssue("I-0001").history.find((entry) => entry.to === "queued").note, /sent to triage/);
  assert.match(store.getIssue("I-0003").history.find((entry) => entry.to === "ready").note, /sent to build/);
  assert.equal(store.getIssue("I-0004").history.length, 1, "other issues are not touched");
  assert.equal(readFileSync(join(ledger, "issues", "I-0004.md"), "utf8"), kept);
  assert.equal(readFileSync(join(ledger, "state.json"), "utf8"), settings);
  assert.deepEqual(await stateLog("I-0001"), ["proposed", "queued"]);

  await up({ store });
  assert.equal(store.getIssue("I-0001").history.length, 3);
  assert.deepEqual(await stateLog("I-0001"), ["proposed", "queued"]);
});
