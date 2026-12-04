// Every write route records who made it: a signed-in session, an API token
// and FACTORY_TOKEN, with sign-in on and off. The routes are read from the
// source of this directory, so a route this file does not cover fails here
// until it is added to a case or to READS (docs/accounts.md#attribution).

import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { ApiTokens, normalizeAccounts } from "../workspace/index.mjs";
import { createAccounts } from "./accounts.mjs";
import { Sessions } from "./sessions.mjs";
import { createHandler } from "./index.mjs";
import { updateInPlace } from "../core/recipe.mjs";

const here = dirname(fileURLToPath(import.meta.url));

// What each case writes: the route words it covers, as "head:x", "id:x", "sub:x".
const ISSUE = "/issues/I-1";
const CASES = [
  { path: "/pause", body: { paused: true }, covers: ["head:pause"] },
  { path: "/restart", body: {}, covers: ["head:restart"] },
  { path: "/update", body: {}, covers: ["head:update"] },
  { path: "/update/cancel", body: {}, covers: ["id:cancel"] },
  { path: "/selfcheck", body: {}, covers: ["head:selfcheck"] },
  { path: "/agent-ping", body: {}, covers: ["head:agent-ping"] },
  { path: "/usage-probe", body: {}, covers: ["head:usage-probe"] },
  { path: "/clone/ship", body: {}, covers: ["head:clone", "id:ship"] },
  { path: "/clone/pull", body: {}, covers: ["id:pull"] },
  { path: "/clone/sync", body: { feedback: "x" }, covers: ["id:sync"] },
  { path: "/context/sync", body: {}, covers: ["head:context"] },
  { path: "/assistant", body: { question: "What is queued?" }, covers: ["head:assistant"] },
  { path: "/worker/retry", body: {}, covers: ["head:worker", "id:retry"] },
  { path: "/worker/trust", body: { fingerprint: "SHA256:x" }, covers: ["id:trust"] },
  { path: "/schedules", body: { id: "nightly", cron: "0 3 * * *", def: "x" }, covers: ["head:schedules"] },
  { path: "/schedules/nightly", body: { cron: "0 4 * * *" }, covers: [] },
  { path: "/schedules/nightly/delete", body: {}, covers: ["sub:delete"] },
  { path: "/schedules/nightly/run", body: {}, covers: ["sub:run"] },
  { path: "/settings", body: { policy: { risk_threshold: 3 } }, covers: ["head:settings"] },
  { path: "/settings", body: { where: "machine", policy: { risk_threshold: 3 } }, covers: [] },
  { path: "/settings", body: { reset: "policy.risk_threshold" }, covers: [] },
  { path: "/settings", body: { add_child: { id: "c", url: "http://127.0.0.1:1" } }, covers: [] },
  { path: "/settings", body: { remove_child: "c" }, covers: [] },
  { path: "/token", body: {}, covers: ["head:token"] },
  { path: "/tokens", body: { name: "key", kind: "automation", role: "viewer", days: 5 }, covers: ["head:tokens"] },
  { path: () => `/tokens/${made.create().id}/revoke`, body: {}, covers: ["sub:revoke"] },
  { path: "/sessions/end-all", body: {}, covers: ["head:sessions", "id:end-all"] },
  { path: "/attachments", body: { data: Buffer.from("png").toString("base64") }, covers: ["head:attachments"] },
  { path: "/issues", body: { title: "Add a thing", body: "please" }, covers: ["head:issues"] },
  { path: "/issues", body: { title: "t", patch: "From abc\n", name: "a.patch" }, covers: [] },
  { path: `${ISSUE}/action`, body: { action: "approve" }, covers: ["sub:action"] },
  { path: `${ISSUE}/action`, body: { action: "request_changes", text: "no" }, covers: [] },
  { path: `${ISSUE}/action`, body: { action: "cancel" }, covers: [] },
  { path: `${ISSUE}/action`, body: { action: "undo" }, covers: [] },
  { path: `${ISSUE}/delegate`, body: { child: "c" }, covers: ["sub:delegate"] },
  { path: `${ISSUE}/reported`, body: { state: "done" }, covers: ["sub:reported"] },
  { path: "/children/c/issues/I-1/action", body: { action: "approve" }, covers: ["head:children"] },
  { path: "/factories/c/start", body: {}, covers: ["head:factories", "sub:start"] },
  { path: "/factories/c/stop", body: {}, covers: ["sub:stop"] },
  { path: "/files/save", body: { files: [{ path: ".jaiph/factory/a.jh", content: "x" }] }, covers: ["head:files", "id:save"] },
  { path: "/files/keep", body: {}, covers: ["id:keep"] },
  { path: "/files/prompt", body: { instruction: "change it" }, covers: ["id:prompt"] },
  { path: "/skills", body: { name: "demo" }, covers: ["head:skills"] },
  { path: "/skills/install", body: { name: "demo" }, covers: ["id:install"] },
  { path: "/skills/demo/stages", body: { stages: ["build"] }, covers: ["sub:stages"] },
  { path: "/skills/demo/remove", body: {}, covers: ["sub:remove"] },
  { path: "/runs/run-1/cancel", body: {}, covers: ["head:runs", "sub:cancel"], recorded: (who) => state.active[0].cancelled_by === who },
];

// Routes that change no state, or none the ledger keeps; each says why.
const READS = [
  "head:activity", "head:defs", "head:graph", "head:needs", "head:progress", "head:search", "head:status", "head:session", // reads
  "head:login", // trades the token for a cookie; changes no state
  "head:logout", // ends the caller's own session only
  "id:by-id", "id:shipped", "id:saves", "id:check", "id:fetch", // reads and dry runs
  "sub:artifacts", "sub:steps", "sub:file", "sub:raw", "sub:patch", // reads
  "sub:callback", "sub:login", // the sign-in flow, before anyone is known
];

test("every route word in this directory is covered here or listed as a read", () => {
  const words = new Set();
  for (const file of readdirSync(here).filter((name) => name.endsWith(".mjs") && !name.endsWith(".test.mjs"))) {
    for (const [, kind, word] of readFileSync(join(here, file), "utf8").matchAll(/\b(head|id|sub) === "([^"]+)"/g)) words.add(`${kind}:${word}`);
  }
  const known = new Set([...CASES.flatMap((entry) => entry.covers), ...READS]);
  assert.deepEqual([...words].filter((word) => !known.has(word)), [], "a new route: add a case that checks who it records, or list it in READS with the reason");
  assert.deepEqual([...known].filter((word) => !words.has(word)), [], "a covered word that is no longer a route");
});

const dir = mkdtempSync(join(tmpdir(), "attribution-"));
const seen = [];
const logged = [];
const state = { active: [] };
const rec = (name, result) => (...args) => {
  seen.push({ name, args });
  return result;
};
const apiTokens = new ApiTokens(dir);
const made = { create: () => apiTokens.create({ name: "spare", kind: "automation", role: "viewer", days: 3 }, "test") };
const factory = {
  baseBranch: "main", paused: false, policy: {}, check: "", children: () => [], waitReason: () => null,
  schedules: () => [{ id: "nightly", def: "x" }], usage: () => ({ probing: false }), updateStatus: () => null,
  markCancelled: (entry, who) => { entry.cancelled_by = who.caller; },
  act: rec("act"), cancelIssue: rec("cancelIssue"), undo: rec("undo"), delegate: rec("delegate"),
  startChild: rec("startChild", {}), stopChild: rec("stopChild", {}), actOnChild: rec("actOnChild", { id: "I-1", state: "review" }),
  setPaused: rec("setPaused"), prepareRestart: rec("prepareRestart"), requestUpdate: rec("requestUpdate"), cancelUpdate: rec("cancelUpdate"),
  addChild: rec("addChild"), removeChild: rec("removeChild"), resetLocal: rec("resetLocal"), updateSettings: rec("updateSettings", { run_id: "r1" }),
  queueShip: rec("queueShip"), retrySync: rec("retrySync", { run_id: "r1" }), checkCapacity: rec("checkCapacity", { run_id: "r1" }),
  askAssistant: rec("askAssistant", { run_id: "r1" }), retryWorker: rec("retryWorker"), trustWorkerHost: rec("trustWorkerHost"),
  createSchedule: rec("createSchedule", { run_id: "r1" }), updateSchedule: rec("updateSchedule", { run_id: "r1" }),
  deleteSchedule: rec("deleteSchedule", { run_id: "r1" }), runSchedule: rec("runSchedule", { run_id: "r1" }),
  saveFiles: rec("saveFiles", { run_id: "r1" }), createFlowEdit: rec("createFlowEdit", { id: "I-2" }), dispatch: rec("dispatch", { run_id: "r1" }),
  submitPatch: rec("submitPatch", { id: "I-3" }), markReported: rec("markReported", { ok: true }),
};
const store = {
  update(ref, recipe, options) { const target = updateInPlace((id) => this.getIssue?.(id), ref, recipe, options); this.saveIssue?.(target); return target; },
  draft(ref) { return typeof ref === "string" ? this.getIssue?.(ref) : ref; },
  state, saveState: () => {}, listIssues: () => [],
  getIssue: (id) => ({ id, state: "done", runs: [], external: { reported: "" } }),
  createIssue: (fields) => { seen.push({ name: "createIssue", args: [fields] }); return { id: "I-4" }; },
  saveAttachment: () => "a.png",
  logDispatch: (entry) => logged.push(entry),
};
const skills = {
  newSkill: () => [{ path: ".jaiph/factory/skills/demo/SKILL.md", content: "x" }], installSkill: () => [{ path: ".jaiph/factory/skills/demo/SKILL.md", content: "x" }],
  assignSkill: () => [{ path: ".jaiph/factory/skills.json", content: "{}" }], removeSkill: () => ({ files: [], remove: [".jaiph/factory/skills/demo"] }),
};
const repo = { shippedFiles: () => ({ k: "h" }), shippedDrift: () => [{ shipped: "k" }], shippedKeyFor: () => null, head: () => "abc" };
const files = { read: () => '{"files":{}}' };
const runs = { ready: async () => {}, summarize: () => ({ run_id: "run-1" }) };
const workers = { byRun: () => ({ cancel: async () => {} }) };
const context = { syncAll: () => {}, list: () => [] };

const sessions = new Sessions();
let server;
let config;
let port = 0;

// One server per way of running: sign-in on or off.
async function serve(accountsOn) {
  config = {
    host: "127.0.0.1", port: 0, publicHosts: [], token: "ui-token", flowsToken: "flows-token", stateDir: dir, env: {}, flowsRel: "flows", tokenSource: "none",
    accounts: normalizeAccounts(accountsOn ? { github: { client_id: "cid" }, users: { alice: "admin" } } : undefined),
  };
  const ctx = { config, store, factory, runs, repo, files, skills, workers, context, apiTokens, restart: () => {}, setToken: rec("setToken", { file: "x" }) };
  ctx.accounts = createAccounts(ctx, { sessions });
  server?.close();
  server = createServer(createHandler(ctx, { webDir: dir }));
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  port = server.address().port;
  config.port = port;
}
before(() => {
  rmSync(join(dir, "api-tokens.json"), { force: true });
});
after(() => {
  server?.close();
  rmSync(dir, { recursive: true, force: true });
});

// The ways to call, each with what it must be recorded as.
const CALLERS = [
  { name: "a signed-in user", accounts: true, who: "alice", headers: () => ({ cookie: `factory_session=${sessions.create({ login: "alice", credential: "c", teams: [] })}` }) },
  { name: "an API token for a user", accounts: true, who: "bob", headers: () => ({ authorization: `Bearer ${apiTokens.create({ name: "bob key", kind: "user", user: "bob", role: "admin", days: 2 }, "t").token}` }) },
  { name: "an API token for a user, sign-in off", accounts: false, who: "bob", headers: () => ({ authorization: `Bearer ${apiTokens.create({ name: "bob key", kind: "user", user: "bob", role: "admin", days: 2 }, "t").token}` }) },
  { name: "an automation token", accounts: false, who: "ci-bot", headers: () => ({ authorization: `Bearer ${apiTokens.create({ name: "ci-bot", kind: "automation", role: "admin", days: 2 }, "t").token}` }) },
  { name: "FACTORY_TOKEN with sign-in on", accounts: true, who: "token", headers: () => ({ authorization: "Bearer ui-token" }) },
  { name: "FACTORY_TOKEN with sign-in off", accounts: false, who: "human", headers: () => ({ authorization: "Bearer ui-token" }) },
];

for (const caller of CALLERS) {
  test(`every write by ${caller.name} is recorded as ${caller.who}`, async () => {
    await serve(caller.accounts);
    for (const entry of CASES) {
      seen.length = 0;
      logged.length = 0;
      state.active = [{ run_id: "run-1" }];
      const path = typeof entry.path === "function" ? entry.path() : entry.path;
      const response = await fetch(`http://127.0.0.1:${port}/api${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...caller.headers() },
        body: JSON.stringify(entry.body),
      });
      const label = `${path} ${JSON.stringify(entry.body)}`;
      assert.ok(response.status < 400, `${label}: ${response.status} ${await response.text()}`);
      const wrote = JSON.stringify([seen, logged]);
      const named = entry.recorded ? entry.recorded(caller.who) : wrote.includes(`"${caller.who}"`);
      assert.ok(named, `${label} did not record ${caller.who}: ${wrote}`);
      // An issue's source is human whoever filed it; only the actor matters.
      if (caller.who !== "human") assert.equal(wrote.replace('"source":"human"', "").includes('"human"'), false, `${label} recorded human: ${wrote}`);
    }
  });
}

test("the workflows' token is recorded as flows, never as a person", async () => {
  await serve(false);
  seen.length = 0;
  const response = await fetch(`http://127.0.0.1:${port}/api/issues`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer flows-token" },
    body: JSON.stringify({ title: "From a workflow", body: "x" }),
  });
  assert.equal(response.status, 201);
  assert.equal(seen.at(-1).args[0].by, "flows");
});
