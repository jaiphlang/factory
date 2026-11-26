import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { Store } from "../ledger/index.mjs";
import { loadBehaviour, loadConfig } from "../workspace/index.mjs";
import { mergeDecision } from "./gates.mjs";
import { PARENT_POLICY_MS, policyGate, refreshParentPolicy } from "./parent-policy.mjs";

const dirs = [];
const servers = [];

function workspace() {
  const dir = mkdtempSync(join(tmpdir(), "factory-policy-"));
  dirs.push(dir);
  return dir;
}

function factoryFor(config, parentPolicy = null) {
  const dir = workspace();
  const store = new Store(join(dir, "ledger"));
  if (parentPolicy) store.state.parent_policy = parentPolicy;
  return {
    config: { ...config, host: "127.0.0.1", port: 7433, publicHosts: [] },
    store,
    clock: { wall: () => 0 },
    log: () => {},
  };
}

function listen(token, policy) {
  const fake = { policy, hits: 0, status: 200 };
  fake.server = createServer((request, response) => {
    fake.hits += 1;
    fake.auth = request.headers.authorization;
    fake.method = request.method;
    fake.path = request.url;
    response.setHeader("content-type", "application/json");
    if (request.headers.authorization !== `Bearer ${token}`) {
      response.statusCode = 401;
      return response.end(JSON.stringify({ error: "token required" }));
    }
    if (fake.status !== 200) {
      response.statusCode = fake.status;
      return response.end(JSON.stringify({ error: "down" }));
    }
    return response.end(JSON.stringify({ policy: fake.policy }));
  });
  servers.push(fake.server);
  return new Promise((done) => fake.server.listen(0, "127.0.0.1", () => {
    fake.url = `http://127.0.0.1:${fake.server.address().port}`;
    done(fake);
  }));
}

const ready = {
  id: "I-0001", type: "change", source: "human", risk: 1, external: null, untrusted: "", audited: "",
  review: { recommendation: "merge" }, patch: { check: "passed" },
};

after(() => {
  for (const server of servers) server.close();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

test("a child with no factory.json of its own gets the parent's values, and each source is reported", () => {
  const config = loadConfig({ FACTORY_WORKSPACE: workspace() });
  loadBehaviour(config);
  assert.equal(config.ownFile, false);
  assert.deepEqual(config.policySet, [], "the shipped defaults are not this factory's own values");
  config.parent = { url: "http://127.0.0.1:9", token_env: "TOP_TOKEN", token: "" };
  const parent = { risk_threshold: 5, auto_merge: "low", auto_merge_max_lines: 50, sensitive_paths: ["secrets/"] };
  const gate = policyGate(factoryFor(config, parent));
  assert.equal(gate.policy.risk_threshold, 5, "the engine default of 3 is stricter and still does not apply");
  assert.equal(gate.policy.auto_merge, "low");
  assert.equal(gate.policy.auto_merge_max_lines, 50);
  assert.deepEqual(gate.policy.sensitive_paths, ["secrets/"]);
  assert.deepEqual(gate.sources, {
    risk_threshold: "parent", auto_merge_max_lines: "parent", sensitive_paths: "parent", auto_merge: "parent",
  });
  assert.equal(gate.policy.max_agents, config.policy.max_agents, "only the merge settings come from the parent");
});

test("a factory.json value applies only when it is stricter, and a looser one is noted", () => {
  const root = workspace();
  const config = loadConfig({ FACTORY_WORKSPACE: root });
  const file = join(config.cloneDir, ".jaiph", "factory", "factory.json");
  mkdirSync(join(config.cloneDir, ".jaiph", "factory"), { recursive: true });
  writeFileSync(file, JSON.stringify({
    policy: { risk_threshold: 1, auto_merge_max_lines: 800, auto_merge: "off", sensitive_paths: ["deploy/"] },
  }));
  loadBehaviour(config);
  assert.deepEqual(config.policySet.sort(), ["auto_merge", "auto_merge_max_lines", "risk_threshold", "sensitive_paths"].sort());
  config.parent = { url: "http://127.0.0.1:9", token_env: "", token: "" };
  const parent = { risk_threshold: 3, auto_merge: "low", auto_merge_max_lines: 200, sensitive_paths: ["secrets/"] };
  const gate = policyGate(factoryFor(config, parent));
  assert.equal(gate.policy.risk_threshold, 1);
  assert.equal(gate.sources.risk_threshold, "own");
  assert.equal(gate.policy.auto_merge_max_lines, 200);
  assert.equal(gate.sources.auto_merge_max_lines, "parent");
  assert.match(gate.notes.auto_merge_max_lines, /800 is above the parent's 200/);
  assert.equal(gate.policy.auto_merge, "off");
  assert.equal(gate.sources.auto_merge, "own");
  assert.deepEqual(gate.policy.sensitive_paths, ["secrets/", "deploy/"]);
  assert.equal(gate.sources.sensitive_paths, "own");
});

test("a factory with no parent keeps its own policy and reports no sources", () => {
  const config = loadConfig({ FACTORY_WORKSPACE: workspace() });
  loadBehaviour(config);
  const gate = policyGate(factoryFor(config));
  assert.equal(gate.sources, null);
  assert.equal(gate.held, false);
  assert.equal(gate.policy.risk_threshold, config.policy.risk_threshold);
  assert.equal(gate.policy.auto_merge, config.policy.auto_merge);
});

test("a child that has never read the parent's policy merges nothing", () => {
  const config = loadConfig({ FACTORY_WORKSPACE: workspace() });
  loadBehaviour(config);
  config.parent = { url: "http://127.0.0.1:9", token_env: "", token: "" };
  config.policySet = ["auto_merge", "risk_threshold"];
  config.policy = { ...config.policy, auto_merge: "low", risk_threshold: 10 };
  const gate = policyGate(factoryFor(config));
  assert.equal(gate.held, true);
  assert.equal(gate.policy.auto_merge, "off");
  const decision = mergeDecision({ policy: gate.policy, policyHeld: true, config }, ready, { lines: 1, paths: ["src/a.js"] });
  assert.equal(decision.auto, false);
  assert.match(decision.reasons.join("\n"), /parent's policy has not been read/);
});

test("the child reads the parent's policy with its token and keeps the last one when the parent does not answer", async () => {
  const parent = { risk_threshold: 4, auto_merge: "low", auto_merge_max_lines: 100, sensitive_paths: ["secrets/"] };
  const remote = await listen("top-secret", parent);
  const config = loadConfig({ FACTORY_WORKSPACE: workspace() });
  loadBehaviour(config);
  config.parent = { url: remote.url, token_env: "TOP_TOKEN", token: "" };
  config.env = { ...config.env, TOP_TOKEN: "top-secret" };
  config.policySet = ["risk_threshold"];
  config.policy = { ...config.policy, risk_threshold: 9 };
  const factory = factoryFor(config);
  await refreshParentPolicy(factory, 0);
  assert.equal(remote.hits, 1);
  assert.equal(remote.method, "GET");
  assert.equal(remote.path, "/api/status");
  assert.equal(remote.auth, "Bearer top-secret");
  assert.equal(factory.store.state.parent_policy.risk_threshold, 4);
  let gate = policyGate(factory);
  assert.equal(gate.policy.risk_threshold, 4, "the child's 9 is looser than the parent");
  assert.equal(gate.sources.risk_threshold, "parent");
  assert.equal(gate.stale, false);

  await refreshParentPolicy(factory, 1000);
  assert.equal(remote.hits, 1, "a recent read is not repeated");

  remote.status = 500;
  await refreshParentPolicy(factory, PARENT_POLICY_MS);
  assert.equal(remote.hits, 2);
  assert.equal(factory.store.state.parent_policy.risk_threshold, 4);
  gate = policyGate(factory);
  assert.equal(gate.policy.risk_threshold, 4, "the last policy still applies");
  assert.equal(gate.policy.auto_merge, "low");
  assert.equal(gate.stale, true);
  assert.equal(JSON.stringify(factory.store.state).includes("top-secret"), false);

  remote.status = 200;
  remote.policy = { risk_threshold: "no" };
  await refreshParentPolicy(factory, PARENT_POLICY_MS * 2);
  assert.equal(factory.store.state.parent_policy.risk_threshold, 4, "an unusable answer does not replace the last policy");
  assert.equal(policyGate(factory).stale, true);
});
