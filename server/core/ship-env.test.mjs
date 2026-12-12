import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { status } from "../http/control.mjs";
import { Store } from "../ledger/index.mjs";
import { REDACTED } from "./redact.mjs";
import { applyShipGrants, grantedValue, heldEnvNames, installShipEnv, redactInPlace, redactRun, redactTree, shipGrantMap, validateEnvNames, validateShipEnv, writeShipEnvNames } from "./ship-env.mjs";

const SECRET = "ship-secret-9f3a2c1b";

test("ship_env is a list of variable names, or absent", () => {
  assert.deepEqual(validateShipEnv(undefined), []);
  assert.deepEqual(validateShipEnv([]), []);
  assert.deepEqual(validateShipEnv(["CURSOR_API_KEY", "DEPLOY_TOKEN"]), ["CURSOR_API_KEY", "DEPLOY_TOKEN"]);
  for (const value of ["CURSOR_API_KEY", { ship_env: ["A"] }, null, [""], ["1TOKEN"], ["has-dash"], ["A", "A"], ["OK", 1]]) {
    assert.throws(() => validateShipEnv(value), /ship_env must be a list of environment variable names|ship_env names must be unique/);
  }
});

test("a listed value reaches ship only; an unlisted declared key is empty", () => {
  const names = ["SHIP_TOKEN"];
  const env = { SHIP_TOKEN: SECRET, UNLISTED: "also-secret-should-not-matter" };
  assert.equal(grantedValue("ship", "SHIP_TOKEN", names, env), SECRET);
  assert.equal(grantedValue("ship", "UNLISTED", names, env), "");
  assert.equal(grantedValue("ship", "SHIP_TOKEN", names, {}), "");
  for (const def of ["pull_into", "sync", "build", "land", "import_github_issues"]) {
    assert.equal(grantedValue(def, "SHIP_TOKEN", names, env), "", def);
  }
  assert.deepEqual(shipGrantMap(names, env), { SHIP_TOKEN: SECRET });
  assert.deepEqual(shipGrantMap(["MISSING"], {}), { MISSING: "" });
});

test("a ship grant forwards a value and grants an empty key empty, without the value on the command", () => {
  const args = ["serve", "--env", "SHIP_TOKEN=", "--env", "UNLISTED="];
  applyShipGrants(args, { SHIP_TOKEN: SECRET, MISSING: "" });
  assert.deepEqual(args, ["serve", "--env", "SHIP_TOKEN", "--env", "UNLISTED=", "--env", "MISSING="]);
  assert.ok(!args.join("\n").includes(SECRET));
});

test("a value shorter than 8 characters is removed as its own token", async () => {
  const short = "s3cr";
  const text = redactRun(`steps used ${short} and SHIP_TOKEN=${short} inside s3cret`, [short]);
  assert.equal(text, "steps used [redacted] and SHIP_TOKEN=[redacted] inside s3cret");
  const status = redactTree({ clone: { pull: { steps: `pushed ${short}`, head: "abc" } }, note: short }, [short]);
  assert.equal(JSON.stringify(status).includes(short), false);
  assert.equal(status.clone.pull.head, "abc");
  const dir = mkdtempSync(join(tmpdir(), "factory-ship-short-"));
  const store = new Store(dir);
  store.redact = redactInPlace;
  store.secretValues = [short];
  const issue = await store.createIssue({ title: "Deploy", body: `the token is ${short}` });
  assert.equal(issue.body.includes(short), false);
  assert.equal(readFileSync(join(dir, "issues", `${issue.id}.md`), "utf8").includes(short), false);
});

test("the value is redacted from a run's text and from a status tree", () => {
  const text = redactRun(`steps used ${SECRET} and SHIP_TOKEN=${SECRET}`, [SECRET]);
  assert.ok(!text.includes(SECRET));
  assert.match(text, new RegExp(`SHIP_TOKEN=${REDACTED.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  const status = redactTree({
    clone: { pull: { steps: `pushed with ${SECRET}`, head: "abc" } },
    worker: { log: [`leak ${SECRET}`] },
    last_error_details: SECRET,
  }, [SECRET]);
  assert.ok(!JSON.stringify(status).includes(SECRET));
  assert.equal(status.clone.pull.head, "abc");
});

test("an issue, the dispatch log and status do not keep the value", async () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-ship-secret-"));
  const store = new Store(dir);
  store.redact = redactInPlace;
  store.secretValues = [SECRET];
  const issue = await store.createIssue({ title: "Deploy", body: `the token is ${SECRET}` });
  assert.equal(issue.body.includes(SECRET), false);
  assert.equal(readFileSync(join(dir, "issues", `${issue.id}.md`), "utf8").includes(SECRET), false);
  await store.logDispatch({ at: new Date().toISOString(), kind: "ship", by: "human", note: `shipped with ${SECRET}` });
  assert.equal(store.dispatches()[0].note.includes(SECRET), false);
  store.state.pull = { steps: SECRET, ok: true };
  await store.saveState();
  assert.equal(readFileSync(join(dir, "state.json"), "utf8").includes(SECRET), false);

  const body = status({
    config: {
      project: "p", version: "", demo: false, token: "", tokenSource: "off", isolation: "host",
      shipSecrets: [SECRET], cloneDir: "/clone", workspace: "/work", flowsRel: "flows", configFile: "/factory.json",
    },
    store: { ...store, listIssues: () => [], state: { active: [], pull: { steps: `used ${SECRET}`, head: "abc" } }, dispatches: () => [] },
    factory: {
      paused: false, policy: {}, policyGate: () => ({ policy: {}, sources: null, notes: {}, held: false, stale: false }), agentSlots: () => ({}), baseBranch: "main", check: "", children: () => [],
      setup: () => [], usage: () => ({}), shipInfo: () => ({ def: "ship", description: "" }), landedWaiting: () => [], lastShip: () => null, laneBusy: () => false, cloneWriting: () => false, laneHoldStatus: () => null,
      codeStatus: () => null, missingDefs: [], missingDefNote: () => "", waitCounts: () => ({}), allWaits: () => ({}), waitReason: () => null,
      idleReason: () => null, symptoms: () => [], lastError: `failed ${SECRET}`, lastErrorDetails: SECRET,
      budget: () => ({ used: 0, limit: 1, exhausted: false }), syncProblem: () => "", lastPause: () => null,
      nextWorkerImage: () => "", loadIssue: () => null, conflictIssue: () => null, updateStatus: () => null,
      localStatus: () => ({ overrides: ["policy.max_agents"], loose: ["lowest safety accepted without you"] }),
    },
    workers: { restarts: 0, lines: [`leak ${SECRET}`], problems: () => [] },
    runs: { keyForRunId: () => "" },
    repo: { head: () => "abc", ahead: () => 0, aheadLog: () => [], needsSync: () => false },
    context: null,
  });
  assert.equal(JSON.stringify(body).includes(SECRET), false);
  assert.equal(body.clone.pull.head, "abc");
  assert.deepEqual(body.overrides, ["policy.max_agents"]);
  assert.deepEqual(body.loose, ["lowest safety accepted without you"]);
});

test("installing ship_env records the names and the secret values", () => {
  const config = { env: { SHIP_TOKEN: SECRET, SHORT_TOKEN: "s3cr", OTHER: "nope" } };
  installShipEnv(config, {});
  assert.deepEqual(config.shipEnv, []);
  assert.deepEqual(config.shipSecrets, []);
  installShipEnv(config, { ship_env: ["SHIP_TOKEN", "SHORT_TOKEN", "UNSET_KEY"] });
  assert.deepEqual(config.shipEnv, ["SHIP_TOKEN", "SHORT_TOKEN", "UNSET_KEY"]);
  assert.deepEqual(config.shipSecrets, [SECRET, "s3cr"]);
  assert.throws(() => installShipEnv(config, { ship_env: ["bad name"] }), /ship_env must be a list/);
});

test("ship_env names are written for the load check, without the values", () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-ship-names-"));
  writeShipEnvNames(dir, ["DEPLOY_TOKEN", "CURSOR_API_KEY"]);
  const file = join(dir, "ship-env-names");
  assert.equal(readFileSync(file, "utf8"), "DEPLOY_TOKEN\nCURSOR_API_KEY\n");
  assert.equal(readFileSync(file, "utf8").includes(SECRET), false);
  writeShipEnvNames(dir, []);
  assert.equal(readFileSync(file, "utf8"), "");
});

test("system names, Jaiph names and every key the factory grants or sets are reserved; tracker names are ordinary", () => {
  for (const name of ["PATH", "HOME", "LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES", "NODE_OPTIONS", "JAIPH_RUNS_DIR", "JAIPH_SERVE_TOKEN", "FACTORY_API", "FACTORY_SCRATCH", "CLAUDE_CODE_OAUTH_TOKEN", "FACTORY_TOKEN"]) {
    assert.throws(() => validateEnvNames([name], "ship_env"), new RegExp(`ship_env cannot list ${name}`), name);
    assert.throws(() => validateEnvNames([name], 'schedule "x" env'), /schedule "x" env cannot list/, name);
  }
  assert.deepEqual(validateEnvNames(["GITHUB_TOKEN", "FACTORY_GITHUB_API", "FACTORY_GITLAB_API", "CURSOR_API_KEY"], "env"), ["GITHUB_TOKEN", "FACTORY_GITHUB_API", "FACTORY_GITLAB_API", "CURSOR_API_KEY"]);
  const many = Array.from({ length: 200 }, (_, index) => `NAME_${index}`);
  assert.equal(validateEnvNames(many, "env").length, 200, "no cap on the count");
});

test("ship_env and schedule env names are held back together, and their values are redacted", () => {
  const config = { env: { SHIP_TOKEN: SECRET, GITHUB_TOKEN: "gh-secret-9f3a2c1b", OTHER: "not-listed-9f3a2c1b" }, schedules: [{ id: "a", env: ["GITHUB_TOKEN", "SHIP_TOKEN"] }, { id: "b" }] };
  installShipEnv(config, { ship_env: ["SHIP_TOKEN"] });
  assert.deepEqual(heldEnvNames(config), ["SHIP_TOKEN", "GITHUB_TOKEN"]);
  assert.deepEqual(config.shipSecrets, [SECRET, "gh-secret-9f3a2c1b"]);
});
