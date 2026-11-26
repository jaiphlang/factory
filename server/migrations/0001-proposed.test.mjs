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

test("proposed issues move to triage, a workflow edit to build, and a second run changes nothing", () => {
  assert.equal(id, "0001-proposed");
  assert.deepEqual(touches, ["ledger"]);
  const ledger = join(stage(), "ledger");
  const kept = readFileSync(join(ledger, "issues", "I-0004.md"), "utf8");
  const settings = readFileSync(join(ledger, "state.json"), "utf8");
  const store = new Store(ledger, { migrating: true });
  up({ store });
  assert.equal(store.getIssue("I-0001").state, "queued");
  assert.equal(store.getIssue("I-0002").state, "queued");
  assert.equal(store.getIssue("I-0002").external.trusted, false, "an untrusted import stays untrusted");
  assert.equal(store.getIssue("I-0003").state, "ready", "a workflow edit has no triage");
  assert.deepEqual(store.getIssue("I-0001").history.map((entry) => [entry.from, entry.to, entry.by]), [["", "proposed", "factory"], ["proposed", "queued", "factory"]]);
  assert.match(store.getIssue("I-0001").history[1].note, /sent to triage/);
  assert.match(store.getIssue("I-0003").history[1].note, /sent to build/);
  assert.equal(store.getIssue("I-0004").history.length, 1, "other issues are not touched");
  assert.equal(readFileSync(join(ledger, "issues", "I-0004.md"), "utf8"), kept);
  assert.equal(readFileSync(join(ledger, "state.json"), "utf8"), settings);
  assert.deepEqual(store.history.read().filter((row) => row.issue === "I-0001").map((row) => row.to), ["proposed", "queued"]);

  up({ store });
  assert.equal(store.getIssue("I-0001").history.length, 2);
  assert.deepEqual(store.history.read().filter((row) => row.issue === "I-0001").map((row) => row.to), ["proposed", "queued"]);
});
